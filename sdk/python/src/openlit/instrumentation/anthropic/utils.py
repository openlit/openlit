"""
Anthropic OpenTelemetry instrumentation utility functions
"""

import json
import logging
import time

from opentelemetry.sdk.resources import (
    DEPLOYMENT_ENVIRONMENT,
    SERVICE_NAME,
    TELEMETRY_SDK_NAME,
)
from opentelemetry.trace import Status, StatusCode

from openlit.__helpers import (
    get_cache_creation_1h_tokens,
    set_span_cost,
    _apply_custom_span_attributes,
    apply_agent_version_attributes,
    calculate_ttft,
    response_as_dict,
    calculate_tbt,
    get_chat_model_cost,
    record_completion_metrics,
    common_span_attributes,
    general_tokens,
    otel_event,
    truncate_message_content,
)
from openlit.semcov import SemanticConvention
from openlit._config import OpenlitConfig

logger = logging.getLogger(__name__)


def _given(kwargs, key):
    """Return a request parameter only when the caller actually set it."""
    value = kwargs.get(key)
    if value is None or value.__class__.__name__ in ("NotGiven", "Omit"):
        return None
    return value


def set_anthropic_request_span_attributes(
    span,
    server_address,
    server_port,
    request_model,
    environment,
    application_name,
    is_stream,
    version,
    kwargs,
):
    """
    Set Anthropic request attributes that are known before the provider returns.

    Request parameters are written only when the caller sent them; provider
    defaults are not facts about the request.
    """

    attributes = {
        TELEMETRY_SDK_NAME: "openlit",
        SemanticConvention.GEN_AI_OPERATION: SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_PROVIDER_NAME: SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC,
        SemanticConvention.SERVER_ADDRESS: server_address,
        SemanticConvention.SERVER_PORT: server_port,
        DEPLOYMENT_ENVIRONMENT: environment,
        SERVICE_NAME: application_name,
        SemanticConvention.GEN_AI_REQUEST_IS_STREAM: is_stream,
        SemanticConvention.GEN_AI_SDK_VERSION: version,
        SemanticConvention.GEN_AI_REQUEST_MODEL: request_model or None,
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE: _given(kwargs, "temperature"),
        SemanticConvention.GEN_AI_REQUEST_TOP_P: _given(kwargs, "top_p"),
        SemanticConvention.GEN_AI_REQUEST_TOP_K: _given(kwargs, "top_k"),
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS: _given(kwargs, "max_tokens"),
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES: _given(
            kwargs, "stop_sequences"
        ),
    }

    for key, value in attributes.items():
        if value is not None:
            span.set_attribute(key, value)

    _apply_custom_span_attributes(span)


def format_content(messages):
    """
    Format the messages into a string for span events.
    """

    if not messages:
        return ""

    formatted_messages = []
    for message in messages:
        if isinstance(message, dict):
            role = message.get("role", "user")
            content = message.get("content", "")
        else:
            # Handle Anthropic object format
            role = getattr(message, "role", "user")
            content = getattr(message, "content", "")

        if isinstance(content, list):
            # Handle structured content (e.g., text + images)
            text_parts = []
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    text_parts.append(part.get("text", ""))
            content = " ".join(text_parts)
        elif not isinstance(content, str):
            content = str(content)

        formatted_messages.append(f"{role}: {content}")

    return "\n".join(formatted_messages)


def normalize_system_blocks(kwargs):
    """Materialize a one-shot ``system`` iterable before the SDK consumes it.

    The Anthropic SDK accepts ``system`` as a string or any iterable of text
    blocks. A generator is consumed by the SDK while sending the request, so
    by the time the response is processed the exhausted generator is no
    longer serializable and the span is wrongly marked failed (#1764).
    Replacing a non-reiterable value with a list keeps the request payload
    identical and leaves telemetry a serializable value.
    """
    system = kwargs.get("system")
    if system is not None and not isinstance(system, (str, list, tuple)):
        try:
            kwargs["system"] = list(system)
        except Exception:  # pylint: disable=broad-except
            logger.debug("Could not materialize system blocks", exc_info=True)


def build_input_messages(messages, system=None):
    """
    Convert Anthropic request messages to OTel input message structure.
    Follows gen-ai-input-messages schema.

    Args:
        messages: Anthropic messages array from request
        system: Optional system instruction string

    Returns:
        List of ChatMessage objects with role and parts
    """
    if not messages:
        return []

    otel_messages = []

    # Add system message first if present
    if system:
        otel_messages.append(
            {"role": "system", "parts": [{"type": "text", "content": system}]}
        )

    for message in messages:
        try:
            # Extract role
            role = (
                message.get("role", "user")
                if isinstance(message, dict)
                else getattr(message, "role", "user")
            )

            # Extract content
            content = (
                message.get("content", "")
                if isinstance(message, dict)
                else getattr(message, "content", "")
            )

            parts = []

            if isinstance(content, list):
                # Multi-part content (text, images, tool results)
                for item in content:
                    item_type = (
                        item.get("type")
                        if isinstance(item, dict)
                        else getattr(item, "type", None)
                    )

                    if item_type == "text":
                        text_content = (
                            item.get("text", "")
                            if isinstance(item, dict)
                            else getattr(item, "text", "")
                        )
                        if text_content:
                            parts.append({"type": "text", "content": text_content})

                    elif item_type == "image":
                        # Anthropic image format: {"type": "image", "source": {"type": "url", "url": "..."}}
                        source = (
                            item.get("source", {})
                            if isinstance(item, dict)
                            else getattr(item, "source", {})
                        )
                        if isinstance(source, dict) and source.get("type") == "url":
                            url = source.get("url", "")
                            if url and not url.startswith("data:"):
                                parts.append(
                                    {"type": "uri", "modality": "image", "uri": url}
                                )

                    elif item_type == "tool_use":
                        # Anthropic tool use in request (assistant message)
                        tool_id = (
                            item.get("id", "")
                            if isinstance(item, dict)
                            else getattr(item, "id", "")
                        )
                        tool_name = (
                            item.get("name", "")
                            if isinstance(item, dict)
                            else getattr(item, "name", "")
                        )
                        tool_input = (
                            item.get("input", {})
                            if isinstance(item, dict)
                            else getattr(item, "input", {})
                        )
                        parts.append(
                            {
                                "type": "tool_call",
                                "id": tool_id,
                                "name": tool_name,
                                "arguments": tool_input,
                            }
                        )

                    elif item_type == "tool_result":
                        # Anthropic tool result (user providing tool response)
                        tool_id = (
                            item.get("tool_use_id", "")
                            if isinstance(item, dict)
                            else getattr(item, "tool_use_id", "")
                        )
                        tool_content = (
                            item.get("content", "")
                            if isinstance(item, dict)
                            else getattr(item, "content", "")
                        )
                        parts.append(
                            {
                                "type": "tool_call_response",
                                "id": tool_id,
                                "response": str(tool_content),
                            }
                        )

            elif isinstance(content, str) and content:
                # Simple string content
                parts.append({"type": "text", "content": content})

            if parts:
                otel_messages.append({"role": role, "parts": parts})

        except Exception as e:
            logger.warning("Failed to process input message: %s", e, exc_info=True)
            continue

    return otel_messages


def _normalize_tool_arguments(tool_args):
    """
    Normalize tool-call arguments to an object for gen_ai.*.messages parts.

    OTel GenAI expects tool_call.arguments to be an object. Streaming Anthropic
    accumulates partial_json as a string; deserialize when possible.
    See: https://github.com/open-telemetry/semantic-conventions-genai
    """
    if isinstance(tool_args, str):
        try:
            return json.loads(tool_args) if tool_args else {}
        except Exception:
            return {"raw": tool_args}
    if tool_args is None:
        return {}
    return tool_args


def _format_tool_args_for_span(tool_args):
    """Serialize one tool-call's arguments for flat span attributes."""
    if isinstance(tool_args, str):
        return tool_args
    try:
        return json.dumps(tool_args)
    except (TypeError, ValueError):
        return str(tool_args)


def _join_tool_field(values):
    """
    Join one field across parallel tool calls, keeping positions aligned.

    Every call contributes a slot, so the nth entry of gen_ai.tool.name,
    gen_ai.tool.call.id, and gen_ai.tool.args always describes the same call
    even when one field is empty. Filtering each field independently would
    shift the columns out of step. A field that is empty for every call
    collapses to "" rather than a run of separators.
    """
    values = [str(value) if value else "" for value in values]
    return ", ".join(values) if any(values) else ""


def build_output_messages(response_text, finish_reason, tool_calls=None):
    """
    Convert Anthropic response to OTel output message structure.
    Follows gen-ai-output-messages schema (ToolCallRequestPart per tool_use).

    Args:
        response_text: Response text from model
        finish_reason: Finish reason from Anthropic (end_turn, max_tokens, stop_sequence, tool_use)
        tool_calls: Optional list of tool calls from response (or a single dict)

    Returns:
        List with single OutputMessage
    """
    parts = []

    try:
        # Add text content if present
        if response_text:
            parts.append({"type": "text", "content": response_text})

        # Parallel tool_use blocks each become a tool_call part with object
        # arguments (OTel ToolCallRequestPart).
        if tool_calls:
            calls = tool_calls if isinstance(tool_calls, list) else [tool_calls]
            for tool_call in calls:
                if not isinstance(tool_call, dict) or not tool_call:
                    continue
                parts.append(
                    {
                        "type": "tool_call",
                        "id": tool_call.get("id", ""),
                        "name": tool_call.get("name", ""),
                        "arguments": _normalize_tool_arguments(
                            tool_call.get("input", {})
                        ),
                    }
                )

        # Map Anthropic finish reasons to OTel standard
        finish_reason_map = {
            "end_turn": "stop",
            "max_tokens": "length",
            "stop_sequence": "stop",
            "tool_use": "tool_call",
        }

        otel_finish_reason = finish_reason_map.get(
            finish_reason, finish_reason or "stop"
        )

        return [
            {"role": "assistant", "parts": parts, "finish_reason": otel_finish_reason}
        ]

    except Exception as e:
        logger.warning("Failed to build output messages: %s", e, exc_info=True)
        return [{"role": "assistant", "parts": [], "finish_reason": "stop"}]


def build_tool_definitions(tools):
    """
    Extract tool/function definitions from Anthropic request.

    Args:
        tools: Tools array from Anthropic request

    Returns:
        List of tool definition objects or None
    """
    if not tools:
        return None

    try:
        tool_definitions = []

        for tool in tools:
            try:
                if isinstance(tool, dict):
                    # Anthropic format already compatible with OTel
                    tool_definitions.append(
                        {
                            "type": "function",
                            "name": tool.get("name", ""),
                            "description": tool.get("description", ""),
                            "parameters": tool.get("input_schema", {}),
                        }
                    )
                else:
                    # Handle object format
                    tool_definitions.append(
                        {
                            "type": "function",
                            "name": getattr(tool, "name", ""),
                            "description": getattr(tool, "description", ""),
                            "parameters": getattr(tool, "input_schema", {}),
                        }
                    )
            except Exception as e:
                logger.warning(
                    "Failed to process tool definition: %s", e, exc_info=True
                )
                continue

        return tool_definitions if tool_definitions else None

    except Exception as e:
        logger.warning("Failed to build tool definitions: %s", e, exc_info=True)
        return None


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

    Args:
        event_provider: The OTel event provider
        operation_name: Operation type (chat)
        request_model: Model from request
        response_model: Model from response
        input_messages: Structured input messages
        output_messages: Structured output messages
        tool_definitions: Tool definitions
        server_address: Server address
        server_port: Server port
        **extra_attrs: Additional attributes (temperature, max_tokens, etc.)
    """
    try:
        if not event_provider:
            return

        # Build event attributes
        attributes = {
            SemanticConvention.GEN_AI_OPERATION: operation_name,
        }

        # Add model attributes
        if request_model:
            attributes[SemanticConvention.GEN_AI_REQUEST_MODEL] = request_model
        if response_model:
            attributes[SemanticConvention.GEN_AI_RESPONSE_MODEL] = response_model

        # Add server attributes
        if server_address:
            attributes[SemanticConvention.SERVER_ADDRESS] = server_address
        if server_port:
            attributes[SemanticConvention.SERVER_PORT] = server_port

        # Add messages
        if input_messages is not None:
            attributes[SemanticConvention.GEN_AI_INPUT_MESSAGES] = input_messages
        if output_messages is not None:
            attributes[SemanticConvention.GEN_AI_OUTPUT_MESSAGES] = output_messages

        # Add tool definitions
        if tool_definitions is not None:
            attributes[SemanticConvention.GEN_AI_TOOL_DEFINITIONS] = tool_definitions

        # Map extra attributes
        for key, value in extra_attrs.items():
            if value is not None:
                if key == "response_id":
                    attributes[SemanticConvention.GEN_AI_RESPONSE_ID] = value
                elif key == "finish_reasons":
                    attributes[SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON] = value
                elif key == "output_type":
                    attributes[SemanticConvention.GEN_AI_OUTPUT_TYPE] = value
                elif key == "temperature":
                    attributes[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] = value
                elif key == "max_tokens":
                    attributes[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] = value
                elif key == "top_p":
                    attributes[SemanticConvention.GEN_AI_REQUEST_TOP_P] = value
                elif key == "top_k":
                    attributes[SemanticConvention.GEN_AI_REQUEST_TOP_K] = value
                elif key == "stop_sequences":
                    attributes[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES] = value
                elif key == "input_tokens":
                    attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] = value
                elif key == "output_tokens":
                    attributes[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] = value
                elif key == "cache_creation_input_tokens":
                    attributes[
                        SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS
                    ] = value
                elif key == "cache_read_input_tokens":
                    attributes[
                        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS
                    ] = value
                elif key == "system_instructions":
                    attributes[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] = value
                elif key == "error_type":
                    attributes[SemanticConvention.ERROR_TYPE] = value
                else:
                    # Pass through any other attributes as-is
                    attributes[key] = value

        # Create and emit event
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

    # Collect message IDs and input token from events (message_start: message.usage)
    if chunked.get("type") == "message_start":
        message = chunked.get("message") or {}
        message_usage = message.get("usage") or {}
        scope._response_id = message.get("id")
        scope._input_tokens = message_usage.get("input_tokens", 0) or 0
        scope._output_tokens = message_usage.get("output_tokens", 0) or 0
        # Extract cache tokens from message_start event (default 0 when absent)
        scope._cache_creation_input_tokens = (
            message_usage.get("cache_creation_input_tokens", 0) or 0
        )
        scope._cache_read_input_tokens = (
            message_usage.get("cache_read_input_tokens", 0) or 0
        )
        scope._cache_creation_1h_input_tokens = (
            get_cache_creation_1h_tokens(message_usage) or 0
        )
        scope._response_model = message.get("model")
        scope._response_role = message.get("role")

    if not hasattr(scope, "_tool_calls_by_index") or scope._tool_calls_by_index is None:
        scope._tool_calls_by_index = {}

    # Collect message IDs and aggregated response from events
    if chunked.get("type") == "content_block_delta":
        delta = chunked.get("delta") or {}
        if delta.get("text"):
            scope._llmresponse += delta.get("text", "")
        elif delta.get("partial_json"):
            # Key by content-block index so parallel tool_use JSON stays separate.
            index = chunked.get("index", 0)
            slot = scope._tool_calls_by_index.setdefault(
                index, {"id": "", "name": "", "input": ""}
            )
            slot["input"] += delta.get("partial_json", "")

    if chunked.get("type") == "content_block_start":
        content_block = chunked.get("content_block") or {}
        if content_block.get("type") == "tool_use":
            index = chunked.get("index", 0)
            slot = scope._tool_calls_by_index.setdefault(
                index, {"id": "", "name": "", "input": ""}
            )
            slot["id"] = content_block.get("id", "") or slot.get("id", "")
            slot["name"] = content_block.get("name", "") or slot.get("name", "")
            if "input" not in slot or slot["input"] is None:
                slot["input"] = ""

    # Collect output tokens and stop reason from events (message_delta: top-level usage, delta)
    if chunked.get("type") == "message_delta":
        usage = chunked.get("usage") or {}
        delta = chunked.get("delta") or {}
        # A partial delta can omit the cumulative count. An explicit zero still wins.
        output_tokens = usage.get("output_tokens")
        if output_tokens is not None:
            scope._output_tokens = output_tokens
        scope._finish_reason = delta.get("stop_reason") or scope._finish_reason
        # Anthropic sends updated cumulative input_tokens on message_delta when
        # server tools are invoked. Like message_start's value, it excludes cache
        # tokens; those are added back when the span is finalized. Only a positive
        # value replaces the message_start count, so a proxy that sends an
        # explicit 0 does not wipe it.
        input_tokens = usage.get("input_tokens")
        if input_tokens and input_tokens > 0:
            scope._input_tokens = input_tokens
        # message_delta carries final usage; update cache token counts when
        # present. The comment always said "when present" and the code did not:
        # a message_delta carrying only output_tokens reset both counters to
        # zero, losing what message_start reported. `is not None` keeps a delta
        # that does report a cache field authoritative while leaving the
        # message_start values alone when it does not, which is what the Go SDK
        # in this repository already does (sdk/go/.../anthropic/streaming.go).
        cache_creation = usage.get("cache_creation_input_tokens")
        cache_creation_1h = get_cache_creation_1h_tokens(usage)
        if cache_creation is not None:
            # A changed total without its TTL split leaves the earlier 1-hour
            # count describing a different total, so it is dropped and the
            # write is priced at the 5-minute rate.
            if cache_creation_1h is None and (cache_creation or 0) != getattr(
                scope, "_cache_creation_input_tokens", 0
            ):
                scope._cache_creation_1h_input_tokens = 0
            scope._cache_creation_input_tokens = cache_creation or 0
        if cache_creation_1h is not None:
            scope._cache_creation_1h_input_tokens = cache_creation_1h
        cache_read = usage.get("cache_read_input_tokens")
        if cache_read is not None:
            scope._cache_read_input_tokens = cache_read or 0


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

    scope._end_time = time.time()
    if len(scope._timestamps) > 1:
        scope._tbt = calculate_tbt(scope._timestamps)

    prompt = format_content(scope._kwargs.get("messages", []))
    request_model = scope._kwargs.get("model", "claude-3-5-sonnet-latest")

    # Calculate tokens and cost
    if hasattr(scope, "_input_tokens") and scope._input_tokens is not None:
        input_tokens = scope._input_tokens
        output_tokens = scope._output_tokens
    else:
        input_tokens = general_tokens(prompt)
        output_tokens = general_tokens(scope._llmresponse)

    # Anthropic's API reports input_tokens exclusive of cache read / creation
    # tokens, so the cache tokens are added on top (prompt_tokens_include_cache
    # stays False).
    cost = get_chat_model_cost(
        request_model,
        pricing_info,
        input_tokens,
        output_tokens,
        cache_read_tokens=getattr(scope, "_cache_read_input_tokens", 0),
        cache_creation_tokens=getattr(scope, "_cache_creation_input_tokens", 0),
        cache_creation_1h_tokens=getattr(scope, "_cache_creation_1h_input_tokens", 0),
    )

    # OTel GenAI semconv: gen_ai.usage.input_tokens includes the cache read
    # and creation counts. The cost call keeps its own raw/cache split, and
    # the cache attributes are reported separately below.
    semconv_input_tokens = (
        input_tokens
        + getattr(scope, "_cache_read_input_tokens", 0)
        + getattr(scope, "_cache_creation_input_tokens", 0)
    )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC,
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

    # Span Attributes for Request parameters
    # Only record parameters the caller actually set; the provider applies its
    # own defaults, so inventing one here would misreport the request.
    for attr, key in (
        (SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, "max_tokens"),
        (SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES, "stop_sequences"),
        (SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, "temperature"),
        (SemanticConvention.GEN_AI_REQUEST_TOP_K, "top_k"),
        (SemanticConvention.GEN_AI_REQUEST_TOP_P, "top_p"),
    ):
        value = _given(scope._kwargs, key)
        if value is not None:
            scope._span.set_attribute(attr, value)

    # Span Attributes for Response parameters
    if scope._response_id:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_ID, scope._response_id
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON, [scope._finish_reason]
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        "text" if isinstance(scope._llmresponse, str) else "json",
    )

    # Flat tool attrs on chat spans are OpenLIT house style (comma-joined,
    # matching openai/utils.py). The OTel-canonical parallel representation is
    # gen_ai.output.messages with one tool_call part per call (built below).
    # gen_ai.tool.name / gen_ai.tool.call.id are OTel attribute names; args also
    # set gen_ai.tool.call.arguments (OTel) alongside legacy gen_ai.tool.args.
    if hasattr(scope, "_tool_calls") and scope._tool_calls:
        calls = (
            scope._tool_calls
            if isinstance(scope._tool_calls, list)
            else [scope._tool_calls]
        )
        calls = [c for c in calls if isinstance(c, dict) and c]
        names = [c.get("name", "") or "" for c in calls]
        ids = [c.get("id", "") or "" for c in calls]
        args = [_format_tool_args_for_span(c.get("input", "")) for c in calls]

        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_NAME,
            _join_tool_field(names),
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_CALL_ID,
            _join_tool_field(ids),
        )
        joined_args = _join_tool_field(args)
        # Tool arguments are model output and can carry user data, so they are
        # only recorded when content capture is on (#1706). Tool names and
        # call ids above are not content and always stay.
        if capture_message_content:
            scope._span.set_attribute(SemanticConvention.GEN_AI_TOOL_ARGS, joined_args)
            # OTel GenAI attribute for tool-call parameters (JSON string on spans).
            if len(calls) == 1:
                scope._span.set_attribute(
                    SemanticConvention.GEN_AI_TOOL_CALL_ARGUMENTS,
                    args[0] if args else "{}",
                )
            elif calls:
                scope._span.set_attribute(
                    SemanticConvention.GEN_AI_TOOL_CALL_ARGUMENTS,
                    json.dumps(
                        [_normalize_tool_arguments(c.get("input", {})) for c in calls]
                    ),
                )

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, semconv_input_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, output_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE,
        semconv_input_tokens + output_tokens,
    )
    set_span_cost(scope._span, cost)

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

    # Compute version hash regardless of content capture so versions still
    # group correctly when capture_message_content=false.
    system_raw = scope._kwargs.get("system")
    system_instr = [{"type": "text", "content": system_raw}] if system_raw else None
    tool_defs = build_tool_definitions(scope._kwargs.get("tools"))
    version_extras = apply_agent_version_attributes(
        scope._span,
        system_instructions=system_instr,
        tool_definitions=tool_defs,
        primary_model=scope._response_model or request_model,
        runtime_config={
            "temperature": _given(scope._kwargs, "temperature"),
            "top_p": _given(scope._kwargs, "top_p"),
            "max_tokens": _given(scope._kwargs, "max_tokens"),
            "provider": SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC,
        },
        providers=[SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC],
    )

    # Build messages regardless of capture so the inference event below can
    # still emit metadata.
    input_msgs = build_input_messages(
        scope._kwargs.get("messages", []),
        system=scope._kwargs.get("system"),
    )
    output_msgs = build_output_messages(
        scope._llmresponse,
        scope._finish_reason,
        scope._tool_calls if hasattr(scope, "_tool_calls") else None,
    )

    if capture_message_content:
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)
        if system_raw:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
                json.dumps(system_instr),
            )

    # Emit inference event independently of content capture so that
    # `openlit.agent.version_hash`, token counts, latency, etc. always make
    # it to the event stream. Match the TS SDK.
    if event_provider:
        try:
            output_type = "text" if isinstance(scope._llmresponse, str) else "json"
            extra = {
                "response_id": scope._response_id,
                "finish_reasons": [scope._finish_reason],
                "output_type": output_type,
                "temperature": _given(scope._kwargs, "temperature"),
                "max_tokens": _given(scope._kwargs, "max_tokens"),
                "top_p": _given(scope._kwargs, "top_p"),
                "top_k": _given(scope._kwargs, "top_k"),
                "stop_sequences": _given(scope._kwargs, "stop_sequences"),
                # Event `gen_ai.usage.input_tokens` reports the cache-inclusive
                # semconv total to match the span; the raw count stays
                # recoverable from the two cache keys below.
                "input_tokens": semconv_input_tokens,
                "output_tokens": output_tokens,
                "cache_read_input_tokens": getattr(
                    scope, "_cache_read_input_tokens", 0
                ),
                "cache_creation_input_tokens": getattr(
                    scope, "_cache_creation_input_tokens", 0
                ),
                **version_extras,
            }
            if capture_message_content and system_raw:
                extra["system_instructions"] = system_instr
            emit_inference_event(
                event_provider=event_provider,
                operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                request_model=request_model,
                response_model=scope._response_model,
                input_messages=input_msgs if capture_message_content else [],
                output_messages=output_msgs if capture_message_content else [],
                tool_definitions=tool_defs if capture_message_content else None,
                server_address=scope._server_address,
                server_port=scope._server_port,
                **extra,
            )
        except Exception as e:
            logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    if not getattr(scope, "_streaming_failed", False):
        scope._span.set_status(Status(StatusCode.OK))

    # Record metrics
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
            SemanticConvention.GEN_AI_SYSTEM_ANTHROPIC,
            scope._server_address,
            scope._server_port,
            request_model,
            scope._response_model,
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            semconv_input_tokens,
            output_tokens,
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
    Process streaming chat response and generate telemetry.
    """

    if scope._tool_calls_by_index:
        scope._tool_calls = [
            scope._tool_calls_by_index[index]
            for index in sorted(scope._tool_calls_by_index)
            if scope._tool_calls_by_index[index].get("id")
            or scope._tool_calls_by_index[index].get("name")
        ] or None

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
    Process non-streaming chat response and generate telemetry.
    """

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    # pylint: disable = no-member
    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span
    scope._response_role = response_dict.get("role", "assistant")

    # Handle token usage including reasoning tokens and cached tokens
    usage = response_dict.get("usage", {})
    scope._input_tokens = usage.get("input_tokens", 0) or 0
    scope._output_tokens = usage.get("output_tokens", 0) or 0
    scope._cache_creation_input_tokens = usage.get("cache_creation_input_tokens", 0) or 0
    scope._cache_read_input_tokens = usage.get("cache_read_input_tokens", 0) or 0
    scope._cache_creation_1h_input_tokens = get_cache_creation_1h_tokens(usage) or 0

    scope._response_model = response_dict.get("model", "")
    scope._finish_reason = response_dict.get("stop_reason", "")
    scope._response_id = response_dict.get("id", "")
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    # Collect text and every parallel tool_use block for OTel output messages.
    content_blocks = response_dict.get("content", []) or []
    scope._llmresponse = "".join(
        block.get("text", "")
        for block in content_blocks
        if isinstance(block, dict) and block.get("type") == "text" and block.get("text")
    )
    scope._tool_calls = [
        {
            "id": block.get("id", ""),
            "name": block.get("name", ""),
            "input": block.get("input", {}),
        }
        for block in content_blocks
        if isinstance(block, dict) and block.get("type") == "tool_use"
    ] or None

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
