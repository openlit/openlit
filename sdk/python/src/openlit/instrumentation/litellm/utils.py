"""
LiteLLM OpenTelemetry instrumentation utility functions
"""

import json
import logging
import time
from urllib.parse import urlparse

from opentelemetry.trace import Status, StatusCode

from openlit.__helpers import (
    apply_agent_version_attributes,
    build_system_instructions_from_messages,
    calculate_ttft,
    response_as_dict,
    calculate_tbt,
    get_chat_model_cost,
    get_embed_model_cost,
    common_span_attributes,
    record_completion_metrics,
    record_embedding_metrics,
    otel_event,
    truncate_message_content,
)
from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention

logger = logging.getLogger(__name__)


def _extract_litellm_cache_tokens(usage):
    """
    Extract cache read / creation token counts from LiteLLM usage.

    LiteLLM normalizes OpenAI- and Anthropic-shaped usage. Cache creation must
    never be taken from ``completion_tokens_details.cached_tokens`` (that field
    is unrelated). Prefer, in order: top-level ``cache_creation_input_tokens``,
    ``prompt_tokens_details.cache_creation_tokens`` / ``cache_write_tokens``,
    then Anthropic ``cache_write_input_tokens``.
    """
    usage = usage or {}
    prompt_details = (
        usage.get("prompt_tokens_details")
        or usage.get("input_tokens_details")
        or {}
    )
    if not isinstance(prompt_details, dict):
        prompt_details = {}

    cache_read = (
        prompt_details.get("cached_tokens")
        or usage.get("cache_read_input_tokens")
        or 0
    ) or 0

    cache_creation = (
        usage.get("cache_creation_input_tokens")
        or prompt_details.get("cache_creation_tokens")
        or prompt_details.get("cache_write_tokens")
        or usage.get("cache_write_input_tokens")
        or 0
    ) or 0

    return cache_read, cache_creation


LITELLM_PROVIDER_HOSTS = {
    "openai": "api.openai.com",
    "azure": "azure.openai.com",
    "anthropic": "api.anthropic.com",
    "cohere": "api.cohere.com",
    "ollama": "localhost",
    "groq": "api.groq.com",
    "mistral": "api.mistral.ai",
    "together_ai": "api.together.xyz",
    "vertex_ai": "aiplatform.googleapis.com",
    "gemini": "generativelanguage.googleapis.com",
    "bedrock": "bedrock-runtime.amazonaws.com",
    "huggingface": "api-inference.huggingface.co",
    "deepseek": "api.deepseek.com",
    "fireworks_ai": "api.fireworks.ai",
    "replicate": "api.replicate.com",
    "ai21": "api.ai21.com",
    "perplexity": "api.perplexity.ai",
    "cerebras": "api.cerebras.ai",
    "xai": "api.x.ai",
    "sambanova": "api.sambanova.ai",
}


# Leading positional parameters of litellm.completion/acompletion and
# litellm.embedding/aembedding, in signature order.
CHAT_POSITIONAL_PARAMS = ("model", "messages")
EMBEDDING_POSITIONAL_PARAMS = ("model", "input")


def merge_positional_args(args, kwargs, param_names):
    """
    Return the call's keyword arguments with leading positional arguments
    mapped to their parameter names, e.g. ``completion(model, messages)``.
    Explicit keyword arguments take precedence. The inputs are not modified.
    """
    return {**dict(zip(param_names, args)), **kwargs}


def get_litellm_server_address(instance, kwargs):
    """
    Resolve server address and port for LiteLLM calls.

    LiteLLM uses module-level functions (not client instances), so the generic
    set_server_address_and_port helper cannot extract a base_url. Instead we
    check kwargs, module-level settings, and infer from the model prefix.
    """
    api_base = kwargs.get("api_base") or kwargs.get("base_url")
    if not api_base:
        api_base = getattr(instance, "api_base", None)

    if api_base and isinstance(api_base, str):
        if api_base.startswith(("http://", "https://")):
            url = urlparse(api_base)
            return (url.hostname or "unknown", url.port or 443)
        return (api_base, 443)

    model = kwargs.get("model", "")
    provider = model.split("/", 1)[0] if "/" in model else ""
    host = LITELLM_PROVIDER_HOSTS.get(provider)
    if host:
        port = 11434 if provider == "ollama" else 443
        return (host, port)

    return ("unknown", 443)


def format_content(messages):
    """
    Process a list of messages to extract content.
    """

    formatted_messages = []
    for message in messages:
        role = message["role"]
        content = message["content"]

        if isinstance(content, list):
            content_str = ", ".join(
                f"{item['type']}: {item['text'] if 'text' in item else item['image_url']}"
                if "type" in item
                else f"text: {item['text']}"
                for item in content
            )
            formatted_messages.append(f"{role}: {content_str}")
        else:
            formatted_messages.append(f"{role}: {content}")

    return "\n".join(formatted_messages)


def build_input_messages(messages):
    """
    Convert LiteLLM request messages to OTel input message structure.
    Follows gen-ai-input-messages schema.
    """
    structured_messages = []

    for msg in messages:
        # Extract role
        role = msg.get("role", "user")

        # Build parts array
        parts = []
        content = msg.get("content", "")

        if isinstance(content, str):
            # Simple text content
            parts.append({"type": "text", "content": content})
        elif isinstance(content, list):
            # Multi-part content (text, images, etc.)
            for part in content:
                if part.get("type") == "text":
                    parts.append({"type": "text", "content": part.get("text", "")})
                elif part.get("type") == "image_url":
                    image_url = part.get("image_url", {}).get("url", "")
                    # Skip data URIs for privacy
                    if not image_url.startswith("data:"):
                        parts.append(
                            {"type": "uri", "modality": "image", "uri": image_url}
                        )

        # Handle tool calls (for assistant messages)
        if "tool_calls" in msg:
            for tool_call in msg.get("tool_calls") or []:
                parts.append(
                    {
                        "type": "tool_call",
                        "id": tool_call.get("id", ""),
                        "name": tool_call.get("function", {}).get("name", ""),
                        "arguments": tool_call.get("function", {}).get("arguments", {}),
                    }
                )

        # Handle tool responses (for tool role)
        if role == "tool" and "tool_call_id" in msg:
            parts.append(
                {
                    "type": "tool_call_response",
                    "id": msg.get("tool_call_id", ""),
                    "response": content,
                }
            )

        if parts:
            structured_messages.append({"role": role, "parts": parts})

    return structured_messages


def build_output_messages(response_text, finish_reason, tool_calls=None):
    """
    Convert LiteLLM response to OTel output message structure.
    Follows gen-ai-output-messages schema.
    """
    parts = []

    # Add text content if present
    if response_text:
        parts.append({"type": "text", "content": response_text})

    # Add tool calls if present
    if tool_calls:
        for tool_call in tool_calls:
            parts.append(
                {
                    "type": "tool_call",
                    "id": tool_call.get("id", ""),
                    "name": tool_call.get("function", {}).get("name", ""),
                    "arguments": tool_call.get("function", {}).get("arguments", {}),
                }
            )

    # Map LiteLLM finish reasons to OTel standard
    finish_reason_map = {
        "stop": "stop",
        "length": "max_tokens",
        "tool_calls": "tool_calls",
        "content_filter": "content_filter",
    }

    otel_finish_reason = finish_reason_map.get(finish_reason, finish_reason)

    return [{"role": "assistant", "parts": parts, "finish_reason": otel_finish_reason}]


def build_tool_definitions(tools):
    """
    Extract tool definitions from request.

    Args:
        tools: LiteLLM tools array (OpenAI-compatible format)

    Returns:
        List of tool definition objects or None
    """
    # LiteLLM uses OpenAI-compatible tool format
    # Direct pass-through
    return tools if tools else None


def _set_span_messages_as_array(span, input_messages, output_messages):
    """Set gen_ai.input.messages and gen_ai.output.messages on span as JSON array strings (OTel)."""
    try:
        truncate_message_content(input_messages)
        truncate_message_content(output_messages)
        if input_messages is not None:
            span.set_attribute(
                SemanticConvention.GEN_AI_INPUT_MESSAGES,
                json.dumps(input_messages)
                if isinstance(input_messages, list)
                else input_messages,
            )
        if output_messages is not None:
            span.set_attribute(
                SemanticConvention.GEN_AI_OUTPUT_MESSAGES,
                json.dumps(output_messages)
                if isinstance(output_messages, list)
                else output_messages,
            )
    except Exception as e:
        logger.warning("Failed to set span message attributes: %s", e, exc_info=True)


def emit_inference_event(
    event_provider,
    operation_name,
    request_model,
    response_model,
    input_messages=None,
    output_messages=None,
    tool_definitions=None,
    server_address=None,
    server_port=None,
    **extra_attrs,
):
    """
    Emit gen_ai.client.inference.operation.details event.
    """
    try:
        if not event_provider:
            return

        attributes = {SemanticConvention.GEN_AI_OPERATION: operation_name}

        if request_model:
            attributes[SemanticConvention.GEN_AI_REQUEST_MODEL] = request_model
        if response_model:
            attributes[SemanticConvention.GEN_AI_RESPONSE_MODEL] = response_model

        if server_address:
            attributes[SemanticConvention.SERVER_ADDRESS] = server_address
        if server_port:
            attributes[SemanticConvention.SERVER_PORT] = server_port

        if input_messages is not None:
            attributes[SemanticConvention.GEN_AI_INPUT_MESSAGES] = input_messages
        if output_messages is not None:
            attributes[SemanticConvention.GEN_AI_OUTPUT_MESSAGES] = output_messages
        if tool_definitions is not None:
            attributes[SemanticConvention.GEN_AI_TOOL_DEFINITIONS] = tool_definitions

        for key, value in extra_attrs.items():
            if key == "response_id" and value is not None:
                attributes[SemanticConvention.GEN_AI_RESPONSE_ID] = value
            elif key == "finish_reasons" and value is not None:
                attributes[SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON] = value
            elif key == "output_type" and value is not None:
                attributes[SemanticConvention.GEN_AI_OUTPUT_TYPE] = value
            elif key == "temperature" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] = value
            elif key == "max_tokens" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] = value
            elif key == "top_p" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_TOP_P] = value
            elif key == "frequency_penalty" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY] = value
            elif key == "presence_penalty" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY] = value
            elif key == "stop_sequences" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES] = value
            elif key == "seed" and value is not None:
                attributes[SemanticConvention.GEN_AI_REQUEST_SEED] = value
            elif key in ("choice_count", "n") and value is not None and value != 1:
                attributes[SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT] = value
            elif key == "input_tokens" and value is not None:
                attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] = value
            elif key == "output_tokens" and value is not None:
                attributes[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] = value
            elif key == "cache_read_input_tokens":
                attributes[SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] = (
                    value if value is not None else 0
                )
            elif key == "cache_creation_input_tokens":
                attributes[
                    SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS
                ] = value if value is not None else 0
            elif key == "error_type" and value is not None:
                attributes[SemanticConvention.ERROR_TYPE] = value
            elif key == "system_instructions" and value is not None:
                attributes[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] = value
            elif key == "conversation_id" and value is not None:
                attributes[SemanticConvention.GEN_AI_CONVERSATION_ID] = value

        event = otel_event(
            name=SemanticConvention.GEN_AI_CLIENT_INFERENCE_OPERATION_DETAILS,
            attributes=attributes,
            body="",
        )
        if not OpenlitConfig.disable_events:
            event_provider.emit(event)
    except Exception as e:
        logger.warning("Failed to emit inference event: %s", e, exc_info=True)


def process_chunk(scope, chunk):
    """
    Process a chunk of response data and update state.
    """

    end_time = time.time()
    # Record the timestamp for the current chunk
    scope._timestamps.append(end_time)

    if len(scope._timestamps) == 1:
        # Calculate time to first chunk
        scope._ttft = calculate_ttft(scope._timestamps, scope._start_time)

    chunked = response_as_dict(chunk)

    # Collect message IDs and aggregated response from events
    if len(chunked.get("choices", [])) > 0 and (
        "delta" in chunked.get("choices")[0]
        and "content" in chunked.get("choices")[0].get("delta", {})
    ):
        content = chunked.get("choices")[0].get("delta").get("content")
        if content:
            scope._llmresponse += content

        # Handle tool calls in streaming - optimized
        delta_tools = chunked.get("choices", [{}])[0].get("delta", {}).get("tool_calls")
        if delta_tools:
            scope._tools = scope._tools or []

            for tool in delta_tools:
                idx = tool.get("index", 0)

                # Extend list if needed
                scope._tools.extend([{}] * (idx + 1 - len(scope._tools)))

                if tool.get("id"):  # New tool (id exists)
                    func = tool.get("function") or {}
                    scope._tools[idx] = {
                        "id": tool["id"],
                        "function": {
                            "name": func.get("name") or "",
                            "arguments": func.get("arguments") or "",
                        },
                        "type": tool.get("type", "function"),
                    }
                elif (
                    scope._tools[idx] and "function" in tool
                ):  # Append args (id is None)
                    new_args = (tool["function"] or {}).get("arguments") or ""
                    scope._tools[idx]["function"]["arguments"] += new_args

    scope._response_id = chunked.get("id") or scope._response_id
    scope._response_model = chunked.get("model") or scope._response_model
    try:
        scope._finish_reason = (
            chunked.get("choices", [])[0].get("finish_reason") or scope._finish_reason
        )
    except (IndexError, AttributeError, TypeError):
        pass
    scope._response_service_tier = (
        str(chunked.get("service_tier") or "") or scope._response_service_tier
    )
    scope._response_system_fingerprint = (
        str(chunked.get("system_fingerprint") or "")
        or scope._response_system_fingerprint
    )

    if chunked.get("usage"):
        usage = chunked.get("usage", {})
        scope._input_tokens = usage.get("prompt_tokens", 0)
        scope._output_tokens = usage.get("completion_tokens", 0)
        (
            scope._cache_read_input_tokens,
            scope._cache_creation_input_tokens,
        ) = _extract_litellm_cache_tokens(usage)
        scope._end_time = time.time()


def common_chat_logic(
    scope,
    pricing_info,
    environment,
    application_name,
    metrics,
    capture_message_content,
    disable_metrics,
    version,
    is_stream,
    event_provider=None,
):
    """
    Process chat request and generate Telemetry
    """

    scope._end_time = getattr(scope, "_end_time", None) or time.time()
    if len(scope._timestamps) > 1:
        scope._tbt = calculate_tbt(scope._timestamps)

    request_model = scope._kwargs.get("model", "openai/gpt-4o")

    # LiteLLM prompt_tokens are inclusive of cache tokens (OpenAI-style /
    # normalized Anthropic totals), so subtract when re-pricing cache.
    cost = get_chat_model_cost(
        request_model,
        pricing_info,
        scope._input_tokens,
        scope._output_tokens,
        cache_read_tokens=getattr(scope, "_cache_read_input_tokens", 0) or 0,
        cache_creation_tokens=getattr(scope, "_cache_creation_input_tokens", 0) or 0,
        prompt_tokens_include_cache=True,
    )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_SYSTEM_LITELLM,
        scope._server_address,
        scope._server_port,
        request_model,
        scope._response_model,
        environment,
        application_name,
        is_stream,
        scope._tbt,
        scope._ttft,
        version,
    )

    def safe_get(value, default):
        return default if value is None else value

    # Span Attributes for Request parameters
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_SEED, safe_get(scope._kwargs.get("seed"), "")
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        safe_get(scope._kwargs.get("frequency_penalty"), 0.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        safe_get(scope._kwargs.get("max_tokens"), -1),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
        safe_get(scope._kwargs.get("presence_penalty"), 0.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
        safe_get(scope._kwargs.get("stop"), []),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE,
        safe_get(scope._kwargs.get("temperature"), 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TOP_P,
        safe_get(scope._kwargs.get("top_p"), 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_USER, safe_get(scope._kwargs.get("user"), "")
    )

    # OpenAI-specific attributes: only set for OpenAI-compatible providers
    provider_prefix = request_model.split("/", 1)[0] if "/" in request_model else ""
    is_openai_compatible = provider_prefix in (
        "openai",
        "azure",
        "azure_text",
        "azure_ai",
        "",
    )
    if is_openai_compatible:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_SERVICE_TIER,
            safe_get(scope._kwargs.get("service_tier"), "auto"),
        )

    # Span Attributes for Response parameters
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_RESPONSE_ID, scope._response_id or ""
    )
    if scope._finish_reason:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
            [scope._finish_reason.lower()],
        )
    if is_openai_compatible:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_SERVICE_TIER,
            scope._response_service_tier,
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_SYSTEM_FINGERPRINT,
            scope._response_system_fingerprint,
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        "text" if isinstance(scope._llmresponse, str) else "json",
    )

    # Span Attributes for Tools
    if scope._tools:
        tools = scope._tools if isinstance(scope._tools, list) else [scope._tools]

        names, ids, args = (
            zip(
                *[
                    (
                        t.get("function", {}).get("name", ""),
                        str(t.get("id", "")),
                        str(t.get("function", {}).get("arguments", "")),
                    )
                    for t in tools
                    if isinstance(t, dict) and t
                ]
            )
            if tools
            else ([], [], [])
        )

        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_NAME, ", ".join(filter(None, names))
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_CALL_ID, ", ".join(filter(None, ids))
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_ARGS, ", ".join(filter(None, args))
        )

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, scope._input_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, scope._output_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE,
        scope._input_tokens + scope._output_tokens,
    )
    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

    # OTel cached token attributes (set even when 0)
    if hasattr(scope, "_cache_read_input_tokens"):
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
            scope._cache_read_input_tokens,
        )
    if hasattr(scope, "_cache_creation_input_tokens"):
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
            scope._cache_creation_input_tokens,
        )

    # Compute system instructions + tool definitions unconditionally so the
    # agent version hash is stable across content-capture toggles.
    system_instr = build_system_instructions_from_messages(
        scope._kwargs.get("messages", [])
    )
    tool_defs = build_tool_definitions(scope._kwargs.get("tools"))

    version_extras = apply_agent_version_attributes(
        scope._span,
        system_instructions=system_instr,
        tool_definitions=tool_defs,
        primary_model=scope._response_model or request_model,
        runtime_config={
            "temperature": scope._kwargs.get("temperature"),
            "top_p": scope._kwargs.get("top_p"),
            "max_tokens": scope._kwargs.get("max_tokens"),
            "provider": SemanticConvention.GEN_AI_SYSTEM_LITELLM,
        },
        providers=[SemanticConvention.GEN_AI_SYSTEM_LITELLM],
    )

    # Build messages regardless of capture so the inference event below can
    # still emit metadata.
    input_msgs = build_input_messages(scope._kwargs.get("messages", []))
    output_msgs = build_output_messages(
        scope._llmresponse, scope._finish_reason, scope._tools
    )

    # Span Attributes for Content (OTel: array structure for gen_ai.input.messages / gen_ai.output.messages)
    if capture_message_content:
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)
        if system_instr:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
                json.dumps(system_instr),
            )

    # Emit inference event independently of content capture.
    if event_provider:
        try:
            extra = {
                "response_id": scope._response_id,
                "finish_reasons": [scope._finish_reason.lower()]
                if scope._finish_reason
                else None,
                "output_type": "text"
                if isinstance(scope._llmresponse, str)
                else "json",
                "temperature": scope._kwargs.get("temperature"),
                "max_tokens": scope._kwargs.get("max_tokens"),
                "top_p": scope._kwargs.get("top_p"),
                "frequency_penalty": scope._kwargs.get("frequency_penalty"),
                "presence_penalty": scope._kwargs.get("presence_penalty"),
                "stop_sequences": scope._kwargs.get("stop"),
                "seed": scope._kwargs.get("seed"),
                "input_tokens": scope._input_tokens,
                "output_tokens": scope._output_tokens,
                "cache_read_input_tokens": getattr(
                    scope, "_cache_read_input_tokens", 0
                ),
                "cache_creation_input_tokens": getattr(
                    scope, "_cache_creation_input_tokens", 0
                ),
                **version_extras,
            }
            if capture_message_content and system_instr:
                extra["system_instructions"] = system_instr
            emit_inference_event(
                event_provider=event_provider,
                operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                request_model=request_model,
                response_model=scope._response_model,
                input_messages=input_msgs if capture_message_content else [],
                output_messages=output_msgs if capture_message_content else [],
                tool_definitions=tool_defs,
                server_address=scope._server_address,
                server_port=scope._server_port,
                **extra,
            )
        except Exception as e:
            logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    # OK is sticky in the OTel SDK: a later set_status(ERROR) is ignored.
    # Stream failures set scope._stream_error before this runs, then
    # handle_exception records ERROR once these attributes are written.
    if getattr(scope, "_stream_error", None) is None:
        scope._span.set_status(Status(StatusCode.OK))

    # Span status and metrics
    if not disable_metrics:
        inter_chunk_durations = None
        if getattr(scope, "_timestamps", None) and len(scope._timestamps) > 1:
            inter_chunk_durations = [
                scope._timestamps[i] - scope._timestamps[i - 1]
                for i in range(1, len(scope._timestamps))
            ]
        record_completion_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
            SemanticConvention.GEN_AI_SYSTEM_LITELLM,
            scope._server_address,
            scope._server_port,
            request_model,
            scope._response_model,
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            scope._input_tokens,
            scope._output_tokens,
            cost,
            scope._tbt,
            scope._ttft,
            is_stream=is_stream,
            time_per_chunk_observations=inter_chunk_durations,
        )


def process_streaming_chat_response(
    scope,
    pricing_info,
    environment,
    application_name,
    metrics,
    capture_message_content=False,
    disable_metrics=False,
    version="",
    event_provider=None,
):
    """
    Process streaming chat request and generate Telemetry
    """

    common_chat_logic(
        scope,
        pricing_info,
        environment,
        application_name,
        metrics,
        capture_message_content,
        disable_metrics,
        version,
        is_stream=True,
        event_provider=event_provider,
    )


def process_chat_response(
    response,
    request_model,
    pricing_info,
    server_port,
    server_address,
    environment,
    application_name,
    metrics,
    start_time,
    span,
    capture_message_content=False,
    disable_metrics=False,
    version="1.0.0",
    event_provider=None,
    **kwargs,
):
    """
    Process chat request and generate Telemetry
    """

    # Create scope object
    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span
    scope._llmresponse = " ".join(
        (choice.get("message", {}).get("content") or "")
        for choice in response_dict.get("choices", [])
    )
    usage = response_dict.get("usage") or {}
    # Handle token usage including reasoning tokens and cached tokens
    scope._input_tokens = usage.get("prompt_tokens", 0)
    scope._output_tokens = usage.get("completion_tokens", 0)
    (
        scope._cache_read_input_tokens,
        scope._cache_creation_input_tokens,
    ) = _extract_litellm_cache_tokens(usage)
    scope._response_id = response_dict.get("id") or ""
    scope._response_model = response_dict.get("model") or ""
    choices = response_dict.get("choices", [])
    first_choice = choices[0] if choices else {}
    raw_fr = first_choice.get("finish_reason")
    scope._finish_reason = str(raw_fr).lower() if raw_fr else ""
    scope._response_service_tier = str(response_dict.get("service_tier") or "")
    scope._response_system_fingerprint = str(
        response_dict.get("system_fingerprint") or ""
    )
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    # Handle tool calls
    if scope._kwargs.get("tools"):
        scope._tools = first_choice.get("message", {}).get("tool_calls")
    else:
        scope._tools = None

    common_chat_logic(
        scope,
        pricing_info,
        environment,
        application_name,
        metrics,
        capture_message_content,
        disable_metrics,
        version,
        is_stream=False,
        event_provider=event_provider,
    )

    return response


def process_embedding_response(
    response,
    request_model,
    pricing_info,
    server_port,
    server_address,
    environment,
    application_name,
    metrics,
    start_time,
    span,
    capture_message_content=False,
    disable_metrics=False,
    version="1.0.0",
    event_provider=None,
    **kwargs,
):
    """
    Process embedding request and generate Telemetry
    """

    # Create scope object
    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span
    scope._input_tokens = (response_dict.get("usage") or {}).get("prompt_tokens", 0)
    scope._response_model = response_dict.get("model") or ""
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    # Calculate cost of the operation
    cost = get_embed_model_cost(request_model, pricing_info, scope._input_tokens)

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
        SemanticConvention.GEN_AI_SYSTEM_LITELLM,
        scope._server_address,
        scope._server_port,
        request_model,
        scope._response_model,
        environment,
        application_name,
        False,
        0,
        scope._end_time - scope._start_time,
        version,
    )

    # Helper function to handle None values with proper defaults
    def safe_get(value, default):
        return default if value is None else value

    # Span Attributes for Request parameters
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_ENCODING_FORMATS,
        [scope._kwargs.get("encoding_format", "float")],
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_USER, safe_get(scope._kwargs.get("user"), "")
    )

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, scope._input_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE, scope._input_tokens
    )
    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

    # Span Attributes for Content
    if capture_message_content:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_INPUT_MESSAGES,
            str(scope._kwargs.get("input", "")),
        )

        # Emit OTel log event
        if event_provider:
            try:
                # For embeddings, input is text strings, output is empty
                input_text = scope._kwargs.get("input", [])
                if isinstance(input_text, str):
                    input_text = [input_text]

                # Create simple text input messages
                input_msgs = [
                    {"role": "user", "parts": [{"type": "text", "content": text}]}
                    for text in input_text
                ]

                emit_inference_event(
                    event_provider=event_provider,
                    operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
                    request_model=request_model,
                    response_model=scope._response_model,
                    input_messages=input_msgs,
                    output_messages=[],
                    tool_definitions=None,
                    server_address=scope._server_address,
                    server_port=scope._server_port,
                    response_id=None,
                    input_tokens=scope._input_tokens,
                )
            except Exception as e:
                logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    scope._span.set_status(Status(StatusCode.OK))

    # Metrics
    if not disable_metrics:
        record_embedding_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
            SemanticConvention.GEN_AI_SYSTEM_LITELLM,
            scope._server_address,
            scope._server_port,
            request_model,
            scope._response_model,
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            scope._input_tokens,
            cost,
        )

    return response
