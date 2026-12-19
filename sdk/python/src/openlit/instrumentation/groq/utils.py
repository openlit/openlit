"""
Groq OpenTelemetry instrumentation utility functions
"""

import json
import logging
import time

from opentelemetry.trace import Status, StatusCode

from openlit.__helpers import (
    set_span_cost,
    append_scope_reasoning,
    apply_agent_version_attributes,
    build_system_instructions_from_messages,
    build_tool_definitions,
    calculate_ttft,
    extract_reasoning_content,
    response_as_dict,
    calculate_tbt,
    general_tokens,
    get_audio_model_cost,
    get_chat_model_cost,
    common_span_attributes,
    record_audio_metrics,
    record_completion_metrics,
    otel_event,
    set_span_reasoning_content,
    truncate_message_content,
)
from openlit.semcov import SemanticConvention
from openlit._config import OpenlitConfig

logger = logging.getLogger(__name__)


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
    Convert Groq request messages to OTel input message structure.
    Follows gen-ai-input-messages schema.
    """
    if not messages:
        return []
    otel_messages = []
    for message in messages:
        try:
            role = (
                message.get("role", "user")
                if isinstance(message, dict)
                else getattr(message, "role", "user")
            )
            content = (
                message.get("content", "")
                if isinstance(message, dict)
                else getattr(message, "content", "")
            )
            parts = []
            if isinstance(content, list):
                for item in content:
                    if isinstance(item, dict) and item.get("type") == "text":
                        text = item.get("text", "")
                        if text:
                            parts.append({"type": "text", "content": text})
                    elif isinstance(item, dict) and item.get("type") == "image_url":
                        url = (item.get("image_url") or {}).get("url", "")
                        if url and not str(url).startswith("data:"):
                            parts.append(
                                {"type": "uri", "modality": "image", "uri": url}
                            )
            elif isinstance(content, str) and content:
                parts.append({"type": "text", "content": content})
            if role == "tool":
                tool_call_id = (
                    message.get("tool_call_id", "")
                    if isinstance(message, dict)
                    else getattr(message, "tool_call_id", "")
                )
                tool_content = content if isinstance(content, str) else str(content)
                parts = [
                    {
                        "type": "tool_call_response",
                        "id": tool_call_id,
                        "response": tool_content,
                    }
                ]
            if parts:
                otel_messages.append({"role": role, "parts": parts})
        except Exception as e:
            logger.warning("Failed to process input message: %s", e, exc_info=True)
            continue
    return otel_messages


def build_output_messages(response_text, finish_reason, tool_calls=None):
    """
    Convert Groq response to OTel output message structure.
    Follows gen-ai-output-messages schema.
    """
    parts = []
    try:
        if response_text:
            parts.append({"type": "text", "content": response_text})
        if tool_calls:
            tools = tool_calls if isinstance(tool_calls, list) else [tool_calls]
            for t in tools:
                if isinstance(t, dict):
                    parts.append(
                        {
                            "type": "tool_call",
                            "id": t.get("id", ""),
                            "name": t.get("function", {}).get("name", ""),
                            "arguments": t.get("function", {}).get("arguments", {}),
                        }
                    )
        finish_reason_map = {
            "stop": "stop",
            "length": "length",
            "content_filter": "content_filter",
            "tool_calls": "tool_call",
            "function_call": "tool_call",
        }
        otel_finish = finish_reason_map.get(finish_reason, finish_reason or "stop")
        return [{"role": "assistant", "parts": parts, "finish_reason": otel_finish}]
    except Exception as e:
        logger.warning("Failed to build output messages: %s", e, exc_info=True)
        return [{"role": "assistant", "parts": [], "finish_reason": "stop"}]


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
        attributes = {
            SemanticConvention.GEN_AI_OPERATION: operation_name,
        }
        if request_model:
            attributes[SemanticConvention.GEN_AI_REQUEST_MODEL] = request_model
        if response_model:
            attributes[SemanticConvention.GEN_AI_RESPONSE_MODEL] = response_model
        if server_address:
            attributes[SemanticConvention.SERVER_ADDRESS] = server_address
        if server_port is not None:
            attributes[SemanticConvention.SERVER_PORT] = server_port
        if input_messages is not None:
            attributes[SemanticConvention.GEN_AI_INPUT_MESSAGES] = input_messages
        if output_messages is not None:
            attributes[SemanticConvention.GEN_AI_OUTPUT_MESSAGES] = output_messages
        if tool_definitions is not None:
            attributes[SemanticConvention.GEN_AI_TOOL_DEFINITIONS] = tool_definitions
        for key, value in extra_attrs.items():
            if value is None and key.endswith("_tokens"):
                continue
            if key == "response_id":
                attributes[SemanticConvention.GEN_AI_RESPONSE_ID] = value
            elif key == "finish_reasons":
                attributes[SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON] = value
            elif key == "output_type":
                attributes[SemanticConvention.GEN_AI_OUTPUT_TYPE] = value
            elif key == "conversation_id":
                attributes[SemanticConvention.GEN_AI_CONVERSATION_ID] = value
            elif key == "temperature":
                attributes[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] = value
            elif key == "max_tokens":
                attributes[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] = value
            elif key == "top_p":
                attributes[SemanticConvention.GEN_AI_REQUEST_TOP_P] = value
            elif key == "frequency_penalty":
                attributes[SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY] = value
            elif key == "presence_penalty":
                attributes[SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY] = value
            elif key == "stop_sequences":
                attributes[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES] = value
            elif key == "seed":
                attributes[SemanticConvention.GEN_AI_REQUEST_SEED] = value
            elif key in ("choice_count", "n"):
                if value != 1:
                    attributes[SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT] = value
            elif key == "input_tokens":
                attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] = value
            elif key == "output_tokens":
                attributes[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] = value
            elif key == "cache_read_input_tokens":
                attributes[SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] = (
                    value
                )
            elif key == "cache_creation_input_tokens":
                attributes[
                    SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS
                ] = value
            elif key == "error_type":
                attributes[SemanticConvention.ERROR_TYPE] = value
            elif key == "system_instructions":
                attributes[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] = value
            else:
                attributes[key] = value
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

    # Collect content + reasoning from streaming deltas (Groq reasoning models
    # emit chain-of-thought on delta.reasoning when reasoning_format=parsed).
    choices = chunked.get("choices") or []
    if choices and isinstance(choices[0], dict) and "delta" in choices[0]:
        delta = choices[0].get("delta") or {}
        content = delta.get("content")
        if content:
            scope._llmresponse += content
        append_scope_reasoning(scope, extract_reasoning_content(delta, "reasoning"))

        delta_tools = delta.get("tool_calls")
        if delta_tools:
            scope._tools = scope._tools or []
            for tool in delta_tools:
                index = tool.get("index", 0)
                scope._tools.extend([{}] * (index + 1 - len(scope._tools)))
                function = tool.get("function") or {}
                if tool.get("id"):
                    scope._tools[index] = {
                        "id": tool["id"],
                        "function": {
                            # `or ""` handles explicit None from OpenAI-compatible SDKs
                            "name": function.get("name") or "",
                            "arguments": function.get("arguments") or "",
                        },
                        "type": tool.get("type", "function"),
                    }
                elif scope._tools[index] and "function" in tool:
                    new_args = function.get("arguments") or ""
                    if scope._tools[index]["function"]["arguments"] is None:
                        scope._tools[index]["function"]["arguments"] = new_args
                    else:
                        scope._tools[index]["function"]["arguments"] += new_args

    # Groq can send usage on a final chunk with no choices. Keep earlier
    # counts when a later chunk only supplies one side of the usage.
    if (
        choices
        and isinstance(choices[0], dict)
        and choices[0].get("finish_reason") is not None
    ):
        scope._finish_reason = choices[0]["finish_reason"]
    metadata = chunked.get("x_groq") or {}
    for usage in (metadata.get("usage"), chunked.get("usage")):
        if not usage:
            continue
        if usage.get("prompt_tokens") is not None:
            scope._input_tokens = usage["prompt_tokens"]
        if usage.get("completion_tokens") is not None:
            scope._output_tokens = usage["completion_tokens"]
        cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens")
        if cached is not None:
            scope._cache_read_input_tokens = cached
        created = (usage.get("input_tokens_details") or {}).get("cache_creation_tokens")
        if created is not None:
            scope._cache_creation_input_tokens = created
    scope._response_id = metadata.get("id") or chunked.get("id") or scope._response_id
    scope._response_model = (
        metadata.get("model") or chunked.get("model") or scope._response_model
    )
    scope._system_fingerprint = (
        metadata.get("system_fingerprint")
        or chunked.get("system_fingerprint")
        or scope._system_fingerprint
    )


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

    request_model = scope._kwargs.get("model", "mixtral-8x7b-32768")
    input_tokens = scope._input_tokens
    output_tokens = scope._output_tokens
    cost = None
    if input_tokens is not None and output_tokens is not None:
        # Groq prompt_tokens are inclusive of cached_tokens.
        cost = get_chat_model_cost(
            request_model,
            pricing_info,
            input_tokens,
            output_tokens,
            cache_read_tokens=scope._cache_read_input_tokens or 0,
            cache_creation_tokens=scope._cache_creation_input_tokens or 0,
            prompt_tokens_include_cache=True,
        )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_SYSTEM_GROQ,
        scope._server_address,
        scope._server_port,
        request_model,
        getattr(scope, "_response_model", request_model),
        environment,
        application_name,
        is_stream,
        scope._tbt,
        scope._ttft,
        version,
    )

    # Span Attributes for Request parameters
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_SEED, scope._kwargs.get("seed", "")
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        scope._kwargs.get("frequency_penalty", 0.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        scope._kwargs.get("max_completion_tokens", -1),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
        scope._kwargs.get("presence_penalty", 0.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES, scope._kwargs.get("stop", [])
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE,
        scope._kwargs.get("temperature", 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TOP_P, scope._kwargs.get("top_p", 1.0)
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_USER, scope._kwargs.get("user", "")
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_SERVICE_TIER,
        scope._kwargs.get("service_tier", "on_demand"),
    )

    # Span Attributes for Response parameters
    if getattr(scope, "_response_id", None):
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_ID, scope._response_id
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON, [scope._finish_reason]
    )
    if hasattr(scope, "_system_fingerprint") and scope._system_fingerprint:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_SYSTEM_FINGERPRINT,
            scope._system_fingerprint,
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        "text" if isinstance(scope._llmresponse, str) else "json",
    )

    # Span Attributes for Tools
    if scope._tools:
        tools = scope._tools if isinstance(scope._tools, list) else [scope._tools]

        filtered_tools = [
            (
                t.get("function", {}).get("name", ""),
                str(t.get("id", "")),
                str(t.get("function", {}).get("arguments", "")),
            )
            for t in tools
            if isinstance(t, dict) and t
        ]
        if filtered_tools:
            names, ids, args = zip(*filtered_tools)
        else:
            names, ids, args = (), (), ()

        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_NAME, ", ".join(filter(None, names))
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_CALL_ID, ", ".join(filter(None, ids))
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_ARGS, ", ".join(filter(None, args))
        )

    if input_tokens is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, input_tokens
        )
    if output_tokens is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, output_tokens
        )
    if input_tokens is not None and output_tokens is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE, input_tokens + output_tokens
        )
        set_span_cost(scope._span, cost)

    if scope._cache_read_input_tokens is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
            scope._cache_read_input_tokens,
        )
    if scope._cache_creation_input_tokens is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
            scope._cache_creation_input_tokens,
        )

    # Always compute the version hash, even when content capture is off.
    system_instr = build_system_instructions_from_messages(
        scope._kwargs.get("messages", [])
    )
    tool_defs = build_tool_definitions(scope._kwargs.get("tools"))
    version_extras = apply_agent_version_attributes(
        scope._span,
        system_instructions=system_instr,
        tool_definitions=tool_defs,
        primary_model=getattr(scope, "_response_model", None) or request_model,
        runtime_config={
            "temperature": scope._kwargs.get("temperature"),
            "top_p": scope._kwargs.get("top_p"),
            "max_tokens": scope._kwargs.get("max_completion_tokens"),
            "provider": SemanticConvention.GEN_AI_SYSTEM_GROQ,
        },
        providers=[SemanticConvention.GEN_AI_SYSTEM_GROQ],
    )

    # Build messages regardless of capture so the inference event below
    # can still emit metadata.
    input_msgs = build_input_messages(scope._kwargs.get("messages", []))
    output_msgs = build_output_messages(
        scope._llmresponse, scope._finish_reason, tool_calls=scope._tools
    )

    # Span Attributes for Content
    if capture_message_content:
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)
        set_span_reasoning_content(scope._span, scope, capture_message_content=True)
        if system_instr:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
                json.dumps(system_instr),
            )

    # Emit inference event independently of content capture so version
    # hash and metadata always reach the event stream. Match the TS SDK.
    if event_provider:
        try:
            extra = {
                "cache_read_input_tokens": scope._cache_read_input_tokens,
                "cache_creation_input_tokens": scope._cache_creation_input_tokens,
                "response_id": getattr(scope, "_response_id", None),
                "finish_reasons": [scope._finish_reason],
                "output_type": "text"
                if isinstance(scope._llmresponse, str)
                else "json",
                "temperature": scope._kwargs.get("temperature"),
                "max_tokens": scope._kwargs.get("max_completion_tokens"),
                "top_p": scope._kwargs.get("top_p"),
                "frequency_penalty": scope._kwargs.get("frequency_penalty"),
                "presence_penalty": scope._kwargs.get("presence_penalty"),
                "stop_sequences": scope._kwargs.get("stop"),
                "seed": scope._kwargs.get("seed"),
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                **version_extras,
            }
            if capture_message_content and system_instr:
                extra["system_instructions"] = system_instr
            emit_inference_event(
                event_provider=event_provider,
                operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                request_model=request_model,
                response_model=getattr(scope, "_response_model", request_model),
                input_messages=input_msgs if capture_message_content else [],
                output_messages=output_msgs if capture_message_content else [],
                tool_definitions=tool_defs,
                server_address=scope._server_address,
                server_port=scope._server_port,
                **extra,
            )
        except Exception as e:
            logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    if not getattr(scope, "_streaming_failed", False):
        scope._span.set_status(Status(StatusCode.OK))

    # Metrics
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
            SemanticConvention.GEN_AI_SYSTEM_GROQ,
            scope._server_address,
            scope._server_port,
            request_model,
            getattr(scope, "_response_model", request_model),
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            input_tokens,
            output_tokens,
            cost,
            scope._tbt,
            scope._ttft,
            is_stream=is_stream,
            time_per_chunk_observations=inter_chunk_durations,
            record_zero_tokens=is_stream,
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
    Process chat request and generate Telemetry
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
    # Handle reasoning content from a non-streaming response (Groq reasoning
    # models). Aggregate across all choices to stay consistent with how
    # scope._llmresponse concatenates content when n > 1.
    reasoning_parts = [
        extract_reasoning_content(choice.get("message", {}), "reasoning")
        for choice in response_dict.get("choices", [])
    ]
    reasoning = " ".join(part for part in reasoning_parts if part).strip()
    if reasoning:
        scope._reasoning_content = reasoning
    scope._response_id = response_dict.get("id")
    scope._response_model = response_dict.get("model") or request_model
    # Handle token usage including reasoning tokens and cached tokens
    usage = response_dict.get("usage") or {}
    scope._input_tokens = usage.get("prompt_tokens", 0)
    scope._output_tokens = usage.get("completion_tokens", 0)
    # Keep the existing fallback for explicit nulls on non-streaming completions.
    if scope._input_tokens is None or scope._output_tokens is None:
        scope._input_tokens = general_tokens(format_content(kwargs.get("messages", [])))
        scope._output_tokens = general_tokens(scope._llmresponse)
    scope._cache_read_input_tokens = (usage.get("prompt_tokens_details") or {}).get(
        "cached_tokens", 0
    ) or 0
    scope._cache_creation_input_tokens = (usage.get("input_tokens_details") or {}).get(
        "cache_creation_tokens", 0
    ) or 0
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs
    scope._system_fingerprint = response_dict.get("system_fingerprint")
    scope._finish_reason = str(
        response_dict.get("choices", [])[0].get("finish_reason", "")
    )

    # Handle tool calls
    if scope._kwargs.get("tools"):
        scope._tools = (
            response_dict.get("choices", [{}])[0].get("message", {}).get("tool_calls")
        )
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


def handle_not_given(value, default=None):
    """
    Handle Groq's NotGiven/Omit sentinel values and None by converting them to defaults.
    """
    if hasattr(value, "__class__") and value.__class__.__name__ in ("NotGiven", "Omit"):
        return default
    if value is None:
        return default
    return value


def common_audio_logic(
    scope,
    request_model,
    pricing_info,
    environment,
    application_name,
    metrics,
    capture_message_content,
    disable_metrics,
    version,
    event_provider=None,
):
    """
    Common logic for processing audio operations.
    """

    # Calculate cost
    input_text = scope._kwargs.get("input", "")
    cost = get_audio_model_cost(request_model, pricing_info, input_text)

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_AUDIO,
        SemanticConvention.GEN_AI_SYSTEM_GROQ,
        scope._server_address,
        scope._server_port,
        request_model,
        request_model,
        environment,
        application_name,
        False,
        scope._tbt,
        scope._ttft,
        version,
    )

    # Span Attributes for Request parameters
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_AUDIO_VOICE,
        handle_not_given(scope._kwargs.get("voice"), "troy"),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_AUDIO_RESPONSE_FORMAT,
        handle_not_given(scope._kwargs.get("response_format"), "wav"),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_AUDIO_SPEED,
        handle_not_given(scope._kwargs.get("speed"), 1.0),
    )

    # Span Attributes for Cost
    set_span_cost(scope._span, cost)

    # Span Attributes for Content (OTel: array structure)
    if capture_message_content:
        input_text = scope._kwargs.get("input", "")
        input_msgs = (
            [{"role": "user", "parts": [{"type": "text", "content": input_text}]}]
            if input_text
            else []
        )
        output_msgs = [
            {
                "role": "assistant",
                "parts": [{"type": "text", "content": "[audio generated]"}],
                "finish_reason": "stop",
            }
        ]
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)

        if event_provider:
            try:
                emit_inference_event(
                    event_provider=event_provider,
                    operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_AUDIO,
                    request_model=request_model,
                    response_model=request_model,
                    input_messages=input_msgs,
                    output_messages=output_msgs,
                    tool_definitions=None,
                    server_address=scope._server_address,
                    server_port=scope._server_port,
                )
            except Exception as e:
                logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    scope._span.set_status(Status(StatusCode.OK))

    # Record metrics
    if not disable_metrics:
        record_audio_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_AUDIO,
            SemanticConvention.GEN_AI_SYSTEM_GROQ,
            scope._server_address,
            scope._server_port,
            request_model,
            request_model,
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            cost,
        )


def process_audio_response(
    response,
    request_model,
    pricing_info,
    server_port,
    server_address,
    environment,
    application_name,
    metrics,
    start_time,
    end_time,
    span,
    capture_message_content=False,
    disable_metrics=False,
    version="1.0.0",
    event_provider=None,
    **kwargs,
):
    """
    Process audio generation response and generate telemetry.
    """

    scope = type("GenericScope", (), {})()

    scope._start_time = start_time
    scope._end_time = end_time
    scope._span = span
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    common_audio_logic(
        scope,
        request_model,
        pricing_info,
        environment,
        application_name,
        metrics,
        capture_message_content,
        disable_metrics,
        version,
        event_provider=event_provider,
    )

    return response


def common_transcription_logic(
    scope,
    request_model,
    pricing_info,
    environment,
    application_name,
    metrics,
    capture_message_content,
    disable_metrics,
    version,
    event_provider=None,
):
    """Common logic for processing audio transcription/translation operations."""

    cost = get_audio_model_cost(
        request_model, pricing_info, None, duration=getattr(scope, "_duration", 0)
    )

    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT,
        SemanticConvention.GEN_AI_SYSTEM_GROQ,
        scope._server_address,
        scope._server_port,
        request_model,
        request_model,
        environment,
        application_name,
        False,
        scope._tbt,
        scope._ttft,
        version,
    )

    language = scope._kwargs.get("language")
    if language:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_AUDIO_LANGUAGE, language
        )
    response_format = scope._kwargs.get("response_format")
    if response_format:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_AUDIO_RESPONSE_FORMAT,
            str(response_format),
        )
    temperature = handle_not_given(scope._kwargs.get("temperature"))
    if temperature is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, temperature
        )

    if hasattr(scope, "_duration") and scope._duration:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_AUDIO_DURATION, scope._duration
        )

    if hasattr(scope, "_input_tokens") and scope._input_tokens:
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

    set_span_cost(scope._span, cost)

    if capture_message_content:
        file_obj = scope._kwargs.get("file")
        if isinstance(file_obj, (tuple, list)) and file_obj:
            # Groq accepts (filename, fileobj[, content_type]) tuples for uploads.
            file_name = file_obj[0]
        elif file_obj is not None:
            file_name = getattr(file_obj, "name", "unknown")
        else:
            file_name = "unknown"
        input_msgs = [
            {
                "role": "user",
                "parts": [{"type": "text", "content": f"[audio file: {file_name}]"}],
            }
        ]
        output_msgs = None
        if hasattr(scope, "_transcription_text") and scope._transcription_text:
            output_msgs = [
                {
                    "role": "assistant",
                    "parts": [{"type": "text", "content": scope._transcription_text}],
                    "finish_reason": "stop",
                }
            ]
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)

        if event_provider:
            try:
                emit_inference_event(
                    event_provider=event_provider,
                    operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT,
                    request_model=request_model,
                    response_model=request_model,
                    input_messages=input_msgs,
                    output_messages=output_msgs,
                    server_address=scope._server_address,
                    server_port=scope._server_port,
                )
            except Exception as e:
                logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    scope._span.set_status(Status(StatusCode.OK))

    if not disable_metrics:
        record_audio_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_SPEECH_TO_TEXT,
            SemanticConvention.GEN_AI_SYSTEM_GROQ,
            scope._server_address,
            scope._server_port,
            request_model,
            request_model,
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            cost,
        )


def process_transcription_response(
    response,
    request_model,
    pricing_info,
    server_port,
    server_address,
    environment,
    application_name,
    metrics,
    start_time,
    end_time,
    span,
    capture_message_content=False,
    disable_metrics=False,
    version="1.0.0",
    event_provider=None,
    **kwargs,
):
    """Process audio transcription/translation response and generate telemetry."""

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = end_time
    scope._span = span
    scope._timestamps = []
    scope._ttft, scope._tbt = end_time - start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    usage = response_dict.get("usage", {})
    if isinstance(usage, dict):
        usage_type = usage.get("type", "duration")
        if usage_type == "tokens":
            scope._input_tokens = usage.get("input_tokens", 0)
            scope._output_tokens = usage.get("output_tokens", 0)
        else:
            scope._input_tokens = 0
            scope._output_tokens = 0
    else:
        scope._input_tokens = 0
        scope._output_tokens = 0

    scope._transcription_text = response_dict.get("text", "")
    scope._language = response_dict.get("language", "")
    scope._duration = response_dict.get("duration", 0)

    common_transcription_logic(
        scope,
        request_model,
        pricing_info,
        environment,
        application_name,
        metrics,
        capture_message_content,
        disable_metrics,
        version,
        event_provider=event_provider,
    )

    return response
