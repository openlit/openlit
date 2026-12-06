"""
VertexAI OpenTelemetry instrumentation utility functions
"""

import json
import logging
import time
from collections.abc import Mapping, Sequence

from opentelemetry.trace import Status, StatusCode

from openlit.__helpers import (
    apply_agent_version_attributes,
    build_tool_definitions,
    calculate_tbt,
    calculate_ttft,
    common_span_attributes,
    general_tokens,
    get_chat_model_cost,
    otel_event,
    record_completion_metrics,
    truncate_message_content,
)
from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention

logger = logging.getLogger(__name__)


_PART_FIELDS = (
    "text",
    "video_metadata",
    "thought",
    "code_execution_result",
    "executable_code",
    "file_data",
    "function_call",
    "function_response",
    "inline_data",
)


def _field(obj, name):
    """Read ``name`` from an SDK object or its dict form, or None if absent."""
    if isinstance(obj, dict):
        return obj.get(name)
    return getattr(obj, name, None)


def _plain(value):
    """Turn proto maps and repeated fields (FunctionCall.args) into JSON-safe values."""
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, Mapping) or hasattr(value, "items"):
        try:
            return {str(k): _plain(v) for k, v in value.items()}
        except Exception:  # pylint: disable=broad-exception-caught
            return str(value)
    if isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        return [_plain(v) for v in value]
    return str(value)


def _generation_config(kwargs):
    """
    Return the call's ``generation_config`` as a dict. The SDK accepts a dict,
    a ``GenerationConfig`` or the gapic proto. Neither object has ``get()``;
    both have ``to_dict``, which the proto defines only on its class.
    """
    config = kwargs.get("generation_config") or {}
    if isinstance(config, Mapping):
        return config
    to_dict = getattr(type(config), "to_dict", None)
    return to_dict(config) if callable(to_dict) else {}


def _is_content(item):
    """True for a Content (object or dict); False for a str, Part or Image."""
    return not isinstance(item, str) and _field(item, "parts") is not None


def _group_contents(contents):
    """
    Yield ``(role, parts)`` per message, the way the Vertex AI SDK reads
    ``contents``: a single item counts as a one-item list, Content items are
    messages, and each run of other items (strings, Parts, Images) is the
    parts of one user message.
    """
    if not contents:
        return
    # Any sequence is a list of items (UserList, a proto RepeatedComposite);
    # anything else is one item. Generators are left alone: the SDK rejects
    # them, and reading one here would consume the caller's prompt.
    if isinstance(contents, (str, bytes)) or not isinstance(contents, Sequence):
        contents = [contents]
    loose_parts = []
    for item in contents:
        if not _is_content(item):
            loose_parts.append(item)
            continue
        if loose_parts:
            yield "user", loose_parts
            loose_parts = []
        yield _field(item, "role") or "user", list(_field(item, "parts") or [])
    if loose_parts:
        yield "user", loose_parts


def format_content(contents):
    """
    Format the VertexAI contents into a string for span events.
    """

    formatted_messages = []
    for role, parts in _group_contents(contents):
        content_str = []
        for part in parts:
            if isinstance(part, str):
                content_str.append(f"text: {part}")
                continue
            # vertexai's Part exposes only some of these fields, so read each
            # one without assuming it exists.
            fields = [
                f"{field}: {value}"
                for field in _PART_FIELDS
                if (value := _field(part, field))
            ]
            # An Image or other object with none of these fields
            content_str.extend(fields or [f"[{type(part).__name__}]"])

        formatted_messages.append(f"{role}: {', '.join(content_str)}")

    return "\n".join(formatted_messages)


def build_input_messages(contents):
    """
    Convert Vertex AI request contents to OTel input message structure.
    Follows gen-ai-input-messages schema.
    """
    otel_messages = []
    for role, parts in _group_contents(contents):
        try:
            otel_parts = []
            for part in parts:
                if isinstance(part, str):
                    otel_parts.append({"type": "text", "content": part})
                    continue
                text = _field(part, "text")
                if text:
                    otel_parts.append({"type": "text", "content": str(text)})
                elif _field(part, "inline_data"):
                    otel_parts.append({"type": "text", "content": "[inline_data]"})
                elif _field(part, "file_data"):
                    otel_parts.append({"type": "text", "content": "[file_data]"})
                elif function_call := _field(part, "function_call"):
                    otel_parts.append(
                        {
                            "type": "tool_call",
                            "id": _field(function_call, "id"),
                            "name": _field(function_call, "name"),
                            "arguments": _plain(_field(function_call, "args")),
                        }
                    )
                elif function_response := _field(part, "function_response"):
                    otel_parts.append(
                        {
                            "type": "tool_call_response",
                            "id": _field(function_response, "id"),
                            "response": _plain(_field(function_response, "response")),
                        }
                    )
                else:
                    # Another recognized field (executable_code, thought, ...),
                    # or an Image or other object the SDK turns into a Part
                    field = next((f for f in _PART_FIELDS if _field(part, f)), None)
                    otel_parts.append(
                        {"type": "text", "content": f"[{field or type(part).__name__}]"}
                    )
            if otel_parts:
                otel_messages.append({"role": role, "parts": otel_parts})
        except Exception as e:
            logger.warning("Failed to process input content: %s", e, exc_info=True)
            continue
    return otel_messages


def build_output_messages(response_text, finish_reason, tool_calls=None):
    """
    Convert Vertex AI response to OTel output message structure.
    Follows gen-ai-output-messages schema.
    """
    parts = []
    try:
        if response_text:
            parts.append({"type": "text", "content": str(response_text)})
        finish_reason_map = {
            "stop": "stop",
            "length": "length",
            "max_tokens": "length",
            "safety": "content_filter",
            "recitation": "content_filter",
            "other": "stop",
        }
        otel_finish = (
            finish_reason_map.get(str(finish_reason), str(finish_reason or "stop"))
            if finish_reason is not None
            else "stop"
        )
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
            elif key == "reasoning_tokens":
                # Vertex/Gemini: thoughts_token_count is separate from
                # candidates_token_count, not a subset of output tokens.
                attributes[SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS] = value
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

    # Aggregate response content
    scope._llmresponse += str(chunk.text)
    # Handle token usage including reasoning tokens and cached tokens
    usage_metadata = getattr(chunk, "usage_metadata", None)
    scope._input_tokens = (
        getattr(usage_metadata, "prompt_token_count", 0) if usage_metadata else 0
    )
    scope._output_tokens = (
        getattr(usage_metadata, "candidates_token_count", 0) if usage_metadata else 0
    )
    scope._reasoning_tokens = (
        getattr(usage_metadata, "thoughts_token_count", 0) if usage_metadata else 0
    ) or 0
    scope._cache_read_input_tokens = (
        getattr(usage_metadata, "cached_content_token_count", 0)
        if usage_metadata
        else 0
    )
    scope._cache_creation_input_tokens = (
        getattr(usage_metadata, "cache_creation_input_tokens", 0)
        if usage_metadata
        else 0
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

    contents = scope._kwargs.get("contents", []) or (
        scope._args[0] if scope._args else []
    )
    prompt = format_content(contents)

    if (
        hasattr(scope, "_input_tokens")
        and scope._input_tokens is not None
        and hasattr(scope, "_output_tokens")
        and scope._output_tokens is not None
    ):
        input_tokens = scope._input_tokens
        output_tokens = scope._output_tokens
    else:
        input_tokens = general_tokens(prompt)
        output_tokens = general_tokens(scope._llmresponse)

    # Vertex AI prompt_token_count includes cached_content_token_count.
    cost = get_chat_model_cost(
        scope._request_model,
        pricing_info,
        input_tokens,
        output_tokens + (getattr(scope, "_reasoning_tokens", 0) or 0),
        cache_read_tokens=getattr(scope, "_cache_read_input_tokens", 0) or 0,
        cache_creation_tokens=getattr(scope, "_cache_creation_input_tokens", 0) or 0,
        prompt_tokens_include_cache=True,
    )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_SYSTEM_VERTEXAI,
        scope._server_address,
        scope._server_port,
        scope._request_model,
        getattr(scope, "_response_model", scope._request_model),
        environment,
        application_name,
        is_stream,
        scope._tbt,
        scope._ttft,
        version,
    )

    # Span Attributes for Request parameters
    inference_config = _generation_config(scope._kwargs)
    attributes = [
        (SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, "frequency_penalty"),
        (SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, "max_output_tokens"),
        (SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY, "presence_penalty"),
        (SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES, "stop_sequences"),
        (SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, "temperature"),
        (SemanticConvention.GEN_AI_REQUEST_TOP_P, "top_p"),
        (SemanticConvention.GEN_AI_REQUEST_TOP_K, "top_k"),
    ]
    for attribute, key in attributes:
        value = inference_config.get(key)
        if value is not None:
            scope._span.set_attribute(attribute, value)

    # Span Attributes for Response parameters
    if getattr(scope, "_response_id", None):
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_ID, scope._response_id
        )
    if getattr(scope, "_finish_reason", None) is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
            [scope._finish_reason],
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        "text" if isinstance(scope._llmresponse, str) else "json",
    )

    # Span Attributes for Tools
    if getattr(scope, "_tools", None):
        tools = scope._tools
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_NAME,
            tools.get("name", "")
            if isinstance(tools, dict)
            else getattr(tools, "name", ""),
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_CALL_ID,
            str(
                tools.get("id", "")
                if isinstance(tools, dict)
                else getattr(tools, "id", "")
            ),
        )
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_TOOL_ARGS,
            str(
                tools.get("parameters", "")
                if isinstance(tools, dict)
                else getattr(tools, "parameters", "")
            ),
        )

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, input_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, output_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE, input_tokens + output_tokens
    )
    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

    # Reasoning tokens
    if (
        hasattr(scope, "_reasoning_tokens")
        and scope._reasoning_tokens
        and scope._reasoning_tokens > 0
    ):
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS,
            scope._reasoning_tokens,
        )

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

    # gen_ai.system_instructions (Vertex/Gemini: from system_instruction kwarg
    # or generation_config). Computed unconditionally so the agent version
    # hash is stable across content-capture toggles.
    gen_config_for_system = _generation_config(scope._kwargs)
    system_instruction = scope._kwargs.get("system_instruction") or (
        gen_config_for_system.get("system_instruction")
        if isinstance(gen_config_for_system, dict)
        else getattr(gen_config_for_system, "system_instruction", None)
    )
    system_instr = None
    if system_instruction:
        system_text = ""
        if isinstance(system_instruction, str):
            system_text = system_instruction
        elif isinstance(system_instruction, (list, tuple)):
            parts_text = []
            for item in system_instruction:
                if isinstance(item, str):
                    parts_text.append(item)
                elif hasattr(item, "text") and item.text:
                    parts_text.append(item.text)
            system_text = "\n".join(parts_text)
        elif hasattr(system_instruction, "parts"):
            parts_text = []
            for part in system_instruction.parts:
                if hasattr(part, "text") and part.text:
                    parts_text.append(part.text)
            system_text = "\n".join(parts_text)
        if system_text:
            system_instr = [{"type": "text", "content": system_text}]

    tool_defs = build_tool_definitions(scope._kwargs.get("tools"))
    gen_config = _generation_config(scope._kwargs)

    version_extras = apply_agent_version_attributes(
        scope._span,
        system_instructions=system_instr,
        tool_definitions=tool_defs,
        primary_model=getattr(scope, "_response_model", None) or scope._request_model,
        runtime_config={
            "temperature": gen_config.get("temperature"),
            "top_p": gen_config.get("top_p"),
            "max_tokens": gen_config.get("max_output_tokens"),
            "provider": SemanticConvention.GEN_AI_SYSTEM_VERTEXAI,
        },
        providers=[SemanticConvention.GEN_AI_SYSTEM_VERTEXAI],
    )

    # Build messages regardless of capture so the inference event below can
    # still emit metadata.
    input_msgs = build_input_messages(
        scope._kwargs.get("contents", []) or (scope._args[0] if scope._args else [])
    )
    output_msgs = build_output_messages(
        scope._llmresponse,
        getattr(scope, "_finish_reason", None),
        tool_calls=getattr(scope, "_tools", None),
    )

    # Span Attributes for Content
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
                "cache_read_input_tokens": getattr(
                    scope, "_cache_read_input_tokens", 0
                ),
                "cache_creation_input_tokens": getattr(
                    scope, "_cache_creation_input_tokens", 0
                ),
                "response_id": getattr(scope, "_response_id", None),
                "finish_reasons": [getattr(scope, "_finish_reason", "")],
                "output_type": "text"
                if isinstance(scope._llmresponse, str)
                else "json",
                "temperature": gen_config.get("temperature"),
                "max_tokens": gen_config.get("max_output_tokens"),
                "top_p": gen_config.get("top_p"),
                "frequency_penalty": gen_config.get("frequency_penalty"),
                "presence_penalty": gen_config.get("presence_penalty"),
                "stop_sequences": gen_config.get("stop_sequences"),
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                **version_extras,
            }
            if hasattr(scope, "_reasoning_tokens") and scope._reasoning_tokens:
                extra["reasoning_tokens"] = scope._reasoning_tokens
            if capture_message_content and system_instr:
                extra["system_instructions"] = system_instr
            emit_inference_event(
                event_provider=event_provider,
                operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                request_model=scope._request_model,
                response_model=getattr(scope, "_response_model", scope._request_model),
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
    # Non-streaming scopes never set _stream_error, so they still record OK.
    if getattr(scope, "_stream_error", None) is None:
        scope._span.set_status(Status(StatusCode.OK))

    # Record metrics
    if not disable_metrics:
        inter_chunk_durations = None
        if getattr(scope, "_timestamps", None) and len(scope._timestamps) > 1:
            inter_chunk_durations = [
                scope._timestamps[i] - scope._timestamps[i - 1]
                for i in range(1, len(scope._timestamps))
            ]
        stream_error = getattr(scope, "_stream_error", None)
        error_type = type(stream_error).__name__ if stream_error is not None else None
        record_completion_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
            SemanticConvention.GEN_AI_SYSTEM_VERTEXAI,
            scope._server_address,
            scope._server_port,
            scope._request_model,
            getattr(scope, "_response_model", scope._request_model),
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            input_tokens,
            output_tokens,
            cost,
            scope._tbt,
            scope._ttft,
            error_type=error_type,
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
    request_args=(),
    **kwargs,
):
    """
    Process non-streaming chat response and generate telemetry.
    ``request_args`` are the call's positional arguments, where
    ``generate_content("prompt")`` passes ``contents``.
    """

    scope = type("GenericScope", (), {})()

    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span
    scope._llmresponse = getattr(response, "text", "") or ""
    # Handle token usage including reasoning tokens and cached tokens
    usage_metadata = getattr(response, "usage_metadata", None)
    scope._input_tokens = (
        getattr(usage_metadata, "prompt_token_count", 0) if usage_metadata else 0
    )
    scope._output_tokens = (
        getattr(usage_metadata, "candidates_token_count", 0) if usage_metadata else 0
    )
    scope._reasoning_tokens = (
        getattr(usage_metadata, "thoughts_token_count", 0) if usage_metadata else 0
    ) or 0
    scope._cache_read_input_tokens = (
        getattr(usage_metadata, "cached_content_token_count", 0)
        if usage_metadata
        else 0
    )
    scope._cache_creation_input_tokens = (
        getattr(usage_metadata, "cache_creation_input_tokens", 0)
        if usage_metadata
        else 0
    )
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._request_model = request_model
    scope._response_model = request_model
    scope._kwargs = kwargs
    scope._args = list(request_args)
    candidates = getattr(response, "candidates", None) or []
    first_candidate = candidates[0] if candidates else None
    scope._finish_reason = (
        str(getattr(first_candidate, "finish_reason", None) or "")
        if first_candidate is not None
        else ""
    )
    scope._response_id = getattr(response, "id", None) or getattr(
        response, "name", None
    )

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


def extract_vertexai_details(instance):
    """
    Extract VertexAI-specific details like location and model name.
    """
    try:
        location = instance._model._location
        request_model = "/".join(instance._model._model_name.split("/")[3:])
    except:
        location = instance._location
        request_model = "/".join(instance._model_name.split("/")[3:])

    server_address = location + "-aiplatform.googleapis.com"
    server_port = 443

    return server_address, server_port, request_model
