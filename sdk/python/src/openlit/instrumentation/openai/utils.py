"""
OpenAI OpenTelemetry instrumentation utility functions
"""

import json
import time
import logging

from opentelemetry.sdk.resources import (
    DEPLOYMENT_ENVIRONMENT,
    SERVICE_NAME,
    TELEMETRY_SDK_NAME,
)
from opentelemetry.trace import Status, StatusCode

from openlit.__helpers import (
    _apply_custom_span_attributes,
    apply_agent_version_attributes,
    calculate_ttft,
    response_as_dict,
    calculate_tbt,
    get_chat_model_cost,
    get_embed_model_cost,
    get_audio_model_cost,
    get_image_model_cost,
    general_tokens,
    record_completion_metrics,
    record_embedding_metrics,
    record_audio_metrics,
    record_image_metrics,
    common_span_attributes,
    otel_event,
    truncate_message_content,
    extract_reasoning_tokens,
    set_reasoning_subset_attributes,
)
from openlit.semcov import SemanticConvention
from openlit._config import OpenlitConfig

logger = logging.getLogger(__name__)


def set_openai_request_span_attributes(
    span,
    operation_name,
    server_address,
    server_port,
    request_model,
    environment,
    application_name,
    is_stream,
    version,
):
    """
    Set OpenAI request attributes that are known before the provider returns.
    """

    attributes = {
        TELEMETRY_SDK_NAME: "openlit",
        SemanticConvention.GEN_AI_OPERATION: operation_name,
        SemanticConvention.GEN_AI_PROVIDER_NAME: SemanticConvention.GEN_AI_SYSTEM_OPENAI,
        SemanticConvention.SERVER_ADDRESS: server_address,
        SemanticConvention.SERVER_PORT: server_port,
        DEPLOYMENT_ENVIRONMENT: environment,
        SERVICE_NAME: application_name,
        SemanticConvention.GEN_AI_REQUEST_IS_STREAM: is_stream,
        SemanticConvention.GEN_AI_SDK_VERSION: version,
    }
    if request_model:
        attributes[SemanticConvention.GEN_AI_REQUEST_MODEL] = request_model

    for key, value in attributes.items():
        if value is not None:
            span.set_attribute(key, value)

    _apply_custom_span_attributes(span)


def set_span_error_type(span, error):
    """Record exception, set error status and OTel error.type on the span."""

    span.record_exception(error)
    error_type = type(error).__name__ or "_OTHER"
    span.set_status(Status(StatusCode.ERROR))
    span.set_attribute(SemanticConvention.ERROR_TYPE, error_type)
    return error_type


def handle_not_given(value, default=None):
    """
    Handle OpenAI's NotGiven/Omit sentinel values and None by converting them to defaults.
    The Responses API uses 'Omit' while the Chat Completions API uses 'NotGiven'.
    """
    if hasattr(value, "__class__") and value.__class__.__name__ in ("NotGiven", "Omit"):
        return default
    if value is None:
        return default
    return value


def set_openai_request_params(span, kwargs):
    """
    Set the request parameters the caller sent, so a failed call keeps them.

    Provider defaults are not written: they are not facts about the request.
    """

    max_tokens = handle_not_given(kwargs.get("max_tokens"))
    if max_tokens is None:
        max_tokens = handle_not_given(kwargs.get("max_output_tokens"))
    if max_tokens is None:
        max_tokens = handle_not_given(kwargs.get("max_completion_tokens"))

    seed = handle_not_given(kwargs.get("seed"))
    if seed is not None:
        try:
            seed = int(seed)
        except (TypeError, ValueError):
            seed = None

    stop = handle_not_given(kwargs.get("stop"))

    attributes = {
        SemanticConvention.GEN_AI_REQUEST_SEED: seed,
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS: max_tokens,
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES: stop,
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE: handle_not_given(
            kwargs.get("temperature")
        ),
        SemanticConvention.GEN_AI_REQUEST_TOP_P: handle_not_given(kwargs.get("top_p")),
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY: handle_not_given(
            kwargs.get("frequency_penalty")
        ),
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY: handle_not_given(
            kwargs.get("presence_penalty")
        ),
        SemanticConvention.GEN_AI_REQUEST_USER: handle_not_given(kwargs.get("user")),
    }

    # Match successful spans: skip the provider defaults ("auto", n=1).
    req_tier = handle_not_given(kwargs.get("service_tier"))
    if req_tier and str(req_tier) != "auto":
        attributes[SemanticConvention.OPENAI_REQUEST_SERVICE_TIER] = str(req_tier)

    n_choices = handle_not_given(kwargs.get("n"))
    if n_choices is not None and n_choices != 1:
        try:
            attributes[SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT] = int(n_choices)
        except (TypeError, ValueError):
            pass

    reasoning = handle_not_given(kwargs.get("reasoning"))
    if isinstance(reasoning, dict):
        effort = reasoning.get("effort")
        if effort:
            attributes[SemanticConvention.GEN_AI_REQUEST_REASONING_EFFORT] = effort

    for key, value in attributes.items():
        if value is not None:
            span.set_attribute(key, value)


def extract_reasoning_content(payload):
    """Return OpenAI-compatible reasoning text from a message or delta payload."""
    if not isinstance(payload, dict):
        return ""
    reasoning = payload.get("reasoning_content") or payload.get("reasoning")
    return reasoning if isinstance(reasoning, str) else ""


def format_content(messages):
    """
    Format the messages into a string for span events.
    Handles both chat completions format and responses API input format.
    """

    if not messages:
        return ""

    # Handle string input (simple case)
    if isinstance(messages, str):
        return messages

    # Handle list of messages
    formatted_messages = []

    for message in messages:
        try:
            if isinstance(message, dict):
                role = message.get("role", "user") or "user"
                content = message.get("content")
                if content is None:
                    # content=None is normal for tool-call assistant turns;
                    # fall back to tool_calls summary or empty string
                    tool_calls = message.get("tool_calls")
                    if tool_calls:
                        content = f"[{len(tool_calls)} tool call(s)]"
                    else:
                        content = ""
            else:
                # Handle message objects (e.g., Pydantic models)
                role = getattr(message, "role", "user") or "user"
                content = getattr(message, "content", None)
                if content is None:
                    content = ""
        except Exception:
            role = "user"
            content = str(message)

        if isinstance(content, list):
            content_str_list = []
            for item in content:
                # Chat completions format
                if item.get("type") == "text":
                    content_str_list.append(f"text: {item.get('text', '')}")
                elif item.get("type") == "image_url" and not item.get(
                    "image_url", {}
                ).get("url", "").startswith("data:"):
                    content_str_list.append(f"image_url: {item['image_url']['url']}")

                # Responses API format
                elif item.get("type") == "input_text":
                    content_str_list.append(f"text: {item.get('text', '')}")
                elif item.get("type") == "input_image":
                    image_url = item.get("image_url", "")
                    if image_url and not image_url.startswith("data:"):
                        content_str_list.append(f"image_url: {image_url}")

            content_str = ", ".join(content_str_list)
            formatted_messages.append(f"{role}: {content_str}")
        else:
            formatted_messages.append(f"{role}: {content}")

    return "\n".join(formatted_messages)


def build_input_messages(messages):
    """
    Convert OpenAI request messages to OTel input message structure.
    Follows https://github.com/open-telemetry/semantic-conventions/blob/main/docs/gen-ai/gen-ai-input-messages.json

    Args:
        messages: OpenAI messages array from request

    Returns:
        List of ChatMessage objects with role and parts
    """
    if not messages:
        return []

    # Handle string input (simple case)
    if isinstance(messages, str):
        return [{"role": "user", "parts": [{"type": "text", "content": messages}]}]

    otel_messages = []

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

            # Build parts array
            parts = []

            if isinstance(content, list):
                # Multi-part content
                for item in content:
                    item_type = (
                        item.get("type")
                        if isinstance(item, dict)
                        else getattr(item, "type", None)
                    )

                    # Chat completions format
                    if item_type == "text":
                        text_content = (
                            item.get("text", "")
                            if isinstance(item, dict)
                            else getattr(item, "text", "")
                        )
                        if text_content:
                            parts.append({"type": "text", "content": text_content})

                    elif item_type == "image_url":
                        image_url_obj = (
                            item.get("image_url", {})
                            if isinstance(item, dict)
                            else getattr(item, "image_url", {})
                        )
                        if isinstance(image_url_obj, dict):
                            url = image_url_obj.get("url", "")
                        else:
                            url = getattr(image_url_obj, "url", "")

                        # Skip data URIs
                        if url and not url.startswith("data:"):
                            parts.append(
                                {"type": "uri", "modality": "image", "uri": url}
                            )

                    # Responses API format
                    elif item_type == "input_text":
                        text_content = (
                            item.get("text", "")
                            if isinstance(item, dict)
                            else getattr(item, "text", "")
                        )
                        if text_content:
                            parts.append({"type": "text", "content": text_content})

                    elif item_type == "input_image":
                        image_url = (
                            item.get("image_url", "")
                            if isinstance(item, dict)
                            else getattr(item, "image_url", "")
                        )
                        if image_url and not image_url.startswith("data:"):
                            parts.append(
                                {"type": "uri", "modality": "image", "uri": image_url}
                            )

                    # Tool call response (assistant sending tool results)
                    elif item_type == "tool_call":
                        tool_call_obj = (
                            item
                            if isinstance(item, dict)
                            else {
                                "id": getattr(item, "id", ""),
                                "name": getattr(item, "name", ""),
                                "arguments": getattr(item, "arguments", {}),
                            }
                        )
                        parts.append(
                            {
                                "type": "tool_call",
                                "id": tool_call_obj.get("id", ""),
                                "name": tool_call_obj.get("name", ""),
                                "arguments": tool_call_obj.get("arguments", {}),
                            }
                        )

            elif isinstance(content, str) and content:
                # Simple string content
                parts.append({"type": "text", "content": content})

            # Handle tool_call_id for tool role messages
            if role == "tool":
                tool_call_id = (
                    message.get("tool_call_id", "")
                    if isinstance(message, dict)
                    else getattr(message, "tool_call_id", "")
                )
                tool_content = content if isinstance(content, str) else str(content)
                # For tool responses, use tool_call_response part type
                parts = [
                    {
                        "type": "tool_call_response",
                        "id": tool_call_id,
                        "response": tool_content,
                    }
                ]

            if parts:  # Only add message if it has content
                otel_message = {"role": role, "parts": parts}

                # Add optional name if present
                name = (
                    message.get("name")
                    if isinstance(message, dict)
                    else getattr(message, "name", None)
                )
                if name:
                    otel_message["name"] = name

                otel_messages.append(otel_message)

        except Exception as e:
            logger.warning("Failed to process input message: %s", e, exc_info=True)
            continue

    return otel_messages


def build_output_messages(response_text, finish_reason, tool_calls=None):
    """
    Convert OpenAI response to OTel output message structure.
    Follows https://github.com/open-telemetry/semantic-conventions/blob/main/docs/gen-ai/gen-ai-output-messages.json

    Args:
        response_text: Response text from model
        finish_reason: Finish reason from OpenAI
        tool_calls: Optional tool calls from response

    Returns:
        List with single OutputMessage (for choice 0)
    """
    parts = []

    try:
        # Add text content if present
        if response_text:
            parts.append({"type": "text", "content": response_text})

        # Add tool calls if present
        if tool_calls:
            if isinstance(tool_calls, list):
                for tool_call in tool_calls:
                    try:
                        # Extract tool call data -- OpenAI nests name/arguments
                        # under a "function" key; fall back to top-level keys for
                        # other providers that use a flat structure.
                        if isinstance(tool_call, dict):
                            func = tool_call.get("function", {})
                            tool_id = tool_call.get("id", "")
                            tool_name = func.get("name", "") or tool_call.get(
                                "name", ""
                            )
                            tool_args = func.get("arguments", "") or tool_call.get(
                                "arguments", {}
                            )
                        else:
                            func = getattr(tool_call, "function", None)
                            tool_id = getattr(tool_call, "id", "")
                            tool_name = (
                                getattr(func, "name", "")
                                if func
                                else getattr(tool_call, "name", "")
                            )
                            tool_args = (
                                getattr(func, "arguments", "")
                                if func
                                else getattr(tool_call, "arguments", {})
                            )

                        # Parse arguments if it's a string
                        if isinstance(tool_args, str):
                            try:
                                tool_args = json.loads(tool_args)
                            except Exception:
                                tool_args = {"raw": tool_args}

                        parts.append(
                            {
                                "type": "tool_call",
                                "id": tool_id,
                                "name": tool_name,
                                "arguments": tool_args,
                            }
                        )
                    except Exception as e:
                        logger.warning(
                            "Failed to process tool call: %s", e, exc_info=True
                        )
                        continue
            elif isinstance(tool_calls, str):
                # Tool calls stored as string (comma-separated names)
                # Just add as text note
                pass

        # Map OpenAI finish reasons to OTel finish reasons
        finish_reason_map = {
            "stop": "stop",
            "length": "length",
            "content_filter": "content_filter",
            "tool_calls": "tool_call",
            "function_call": "tool_call",
        }

        otel_finish_reason = finish_reason_map.get(
            finish_reason, finish_reason or "stop"
        )

        return [
            {"role": "assistant", "parts": parts, "finish_reason": otel_finish_reason}
        ]

    except Exception as e:
        logger.warning("Failed to build output messages: %s", e, exc_info=True)
        # Return minimal valid structure
        return [{"role": "assistant", "parts": [], "finish_reason": "stop"}]


def build_tool_definitions(tools):
    """
    Extract tool/function definitions from request.

    Args:
        tools: Tools array from OpenAI request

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
                    # Extract function definition
                    if tool.get("type") == "function" and "function" in tool:
                        func = tool["function"]
                        tool_definitions.append(
                            {
                                "type": "function",
                                "name": func.get("name", ""),
                                "description": func.get("description", ""),
                                "parameters": func.get("parameters", {}),
                            }
                        )
                else:
                    # Handle object format
                    if getattr(tool, "type", None) == "function":
                        func = getattr(tool, "function", None)
                        if func:
                            tool_definitions.append(
                                {
                                    "type": "function",
                                    "name": getattr(func, "name", ""),
                                    "description": getattr(func, "description", ""),
                                    "parameters": getattr(func, "parameters", {}),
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


def build_system_instructions_from_messages(messages):
    """
    Extract system message(s) from chat messages for gen_ai.system_instructions.
    Returns list of { type: "text", content: "..." } per OTel schema, or None.
    """
    if not messages:
        return None
    instructions = []
    for msg in messages:
        role = (
            msg.get("role", "") if isinstance(msg, dict) else getattr(msg, "role", "")
        )
        if role != "system":
            continue
        content = (
            msg.get("content", "")
            if isinstance(msg, dict)
            else getattr(msg, "content", "")
        )
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    text = part.get("text", "")
                    if text:
                        instructions.append({"type": "text", "content": text})
        elif content:
            instructions.append({"type": "text", "content": str(content)})
    return instructions if instructions else None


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
        operation_name: Operation type (chat, embeddings, etc.)
        request_model: Model from request
        response_model: Model from response
        input_messages: Structured input messages (optional)
        output_messages: Structured output messages (optional)
        tool_definitions: Tool definitions (optional)
        server_address: Server address (optional)
        server_port: Server port (optional)
        **extra_attrs: Additional attributes (response_id, finish_reasons, etc.)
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

        # Add message attributes (structured format required for events per OTel spec)
        if input_messages is not None:
            attributes[SemanticConvention.GEN_AI_INPUT_MESSAGES] = input_messages
        if output_messages is not None:
            attributes[SemanticConvention.GEN_AI_OUTPUT_MESSAGES] = output_messages

        # Add tool definitions
        if tool_definitions is not None:
            attributes[SemanticConvention.GEN_AI_TOOL_DEFINITIONS] = tool_definitions

        # Add extra attributes with proper mapping to semantic conventions
        for key, value in extra_attrs.items():
            if value is not None:
                # Map common keys to semantic conventions
                if key == "response_id":
                    attributes[SemanticConvention.GEN_AI_RESPONSE_ID] = value
                elif key == "finish_reasons":
                    attributes[SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON] = value
                elif key == "output_type":
                    attributes[SemanticConvention.GEN_AI_OUTPUT_TYPE] = value
                elif key == "conversation_id":
                    # Note: OpenAI doesn't provide conversation_id, but included for completeness
                    attributes["gen_ai.conversation.id"] = value
                elif key == "temperature":
                    attributes[SemanticConvention.GEN_AI_REQUEST_TEMPERATURE] = value
                elif key == "max_tokens":
                    attributes[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS] = value
                elif key == "top_p":
                    attributes[SemanticConvention.GEN_AI_REQUEST_TOP_P] = value
                elif key == "frequency_penalty":
                    attributes[SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY] = (
                        value
                    )
                elif key == "presence_penalty":
                    attributes[SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY] = (
                        value
                    )
                elif key == "stop_sequences":
                    attributes[SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES] = value
                elif key == "seed":
                    attributes[SemanticConvention.GEN_AI_REQUEST_SEED] = value
                elif key in ("choice_count", "n"):
                    # Only add if not 1 (per spec: conditionally required if ≠1)
                    if value != 1:
                        attributes[SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT] = (
                            value
                        )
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
                elif key == "error_type":
                    attributes[SemanticConvention.ERROR_TYPE] = value
                elif key == "system_instructions":
                    attributes[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] = value
                else:
                    # Pass through any other attributes as-is
                    attributes[key] = value

        # Create and emit event
        event = otel_event(
            name=SemanticConvention.GEN_AI_CLIENT_INFERENCE_OPERATION_DETAILS,
            attributes=attributes,
            body="",  # Per spec, all data in attributes
        )

        if not OpenlitConfig.disable_events:
            event_provider.emit(event)

    except Exception as e:
        logger.warning("Failed to emit inference event: %s", e, exc_info=True)


def process_chat_chunk(scope, chunk):
    """
    Process a chunk of chat response data and update state.
    """

    end_time = time.time()
    scope._timestamps.append(end_time)

    if len(scope._timestamps) == 1:
        scope._ttft = calculate_ttft(scope._timestamps, scope._start_time)

    chunked = response_as_dict(chunk)

    # Extract content from chat completions
    if len(chunked.get("choices", [])) > 0 and "delta" in chunked.get("choices")[0]:
        delta = chunked.get("choices")[0]["delta"]
        content = delta.get("content")
        if content:
            scope._llmresponse += content

        reasoning_content = extract_reasoning_content(delta)
        if reasoning_content:
            if not hasattr(scope, "_reasoning_content"):
                scope._reasoning_content = ""
            scope._reasoning_content += reasoning_content

        # Handle tool calls in streaming - optimized
        delta_tools = delta.get("tool_calls")
        if delta_tools:
            scope._tools = scope._tools or []

            for tool in delta_tools:
                idx = tool.get("index", 0)

                # Extend list if needed
                scope._tools.extend([{}] * (idx + 1 - len(scope._tools)))

                if tool.get("id"):  # New tool (id exists)
                    func = tool.get("function", {})
                    scope._tools[idx] = {
                        "id": tool["id"],
                        "function": {
                            # Use `or ""` to handle explicit None values from some providers
                            "name": func.get("name") or "",
                            "arguments": func.get("arguments") or "",
                        },
                        "type": tool.get("type", "function"),
                    }
                elif (
                    scope._tools[idx] and "function" in tool
                ):  # Append args (id is None)
                    # Handle None arguments - some providers return None instead of ""
                    new_args = tool["function"].get("arguments") or ""
                    if scope._tools[idx]["function"]["arguments"] is None:
                        scope._tools[idx]["function"]["arguments"] = new_args
                    else:
                        scope._tools[idx]["function"]["arguments"] += new_args

    # Extract metadata
    scope._response_id = chunked.get("id") or scope._response_id
    scope._response_model = chunked.get("model") or scope._response_model

    try:
        scope._finish_reason = (
            chunked.get("choices", [])[0].get("finish_reason") or scope._finish_reason
        )
    except (IndexError, AttributeError, TypeError):
        pass

    # Extract token usage from the final streaming chunk (sent when
    # stream_options={"include_usage": True}).  The usage chunk typically
    # has an empty choices list, so this must run outside the choices block.
    usage = chunked.get("usage")
    if isinstance(usage, dict):
        input_tokens = usage.get("prompt_tokens")
        output_tokens = usage.get("completion_tokens")
        if input_tokens is not None:
            scope._input_tokens = input_tokens
            scope._input_tokens_reported = True
        if output_tokens is not None:
            scope._output_tokens = output_tokens
            scope._output_tokens_reported = True
        prompt_tokens_details = usage.get("prompt_tokens_details") or {}
        if not isinstance(prompt_tokens_details, dict):
            prompt_tokens_details = {}
        scope._cache_read_input_tokens = (
            prompt_tokens_details.get("cached_tokens", 0) or 0
        )
        scope._cache_creation_input_tokens = (
            prompt_tokens_details.get("cache_write_tokens", 0) or 0
        )
        # Reasoning tokens (subset of completion_tokens) from the final
        # streaming chunk (stream_options={"include_usage": True}).
        scope._reasoning_tokens = extract_reasoning_tokens(
            usage, "completion_tokens_details"
        )

    scope._system_fingerprint = (
        chunked.get("system_fingerprint") or scope._system_fingerprint
    )
    scope._service_tier = chunked.get("service_tier") or scope._service_tier


def process_response_chunk(scope, chunk):
    """
    Process a chunk of response API data and update state.
    """

    end_time = time.time()
    scope._timestamps.append(end_time)

    if len(scope._timestamps) == 1:
        scope._ttft = calculate_ttft(scope._timestamps, scope._start_time)

    chunked = response_as_dict(chunk)

    # Extract content from responses API
    if chunked.get("type") == "response.output_text.delta":
        scope._llmresponse += chunked.get("delta", "")

    # Handle tool calls in streaming for responses API
    elif chunked.get("type") == "response.output_item.added":
        # New tool call item added
        if not hasattr(scope, "_response_tools") or scope._response_tools is None:
            scope._response_tools = []

        item = chunked.get("item", {})
        if item.get("type") == "function_call":
            scope._response_tools.append(
                {
                    "id": item.get("id", ""),
                    "call_id": item.get("call_id", ""),
                    "name": item.get("name", ""),
                    "type": item.get("type", "function_call"),
                    "arguments": item.get("arguments", ""),
                    "status": item.get("status", "in_progress"),
                }
            )

    elif chunked.get("type") == "response.function_call_arguments.delta":
        # Tool arguments being streamed
        if hasattr(scope, "_response_tools") and scope._response_tools:
            item_id = chunked.get("item_id", "")
            delta = chunked.get("delta", "")

            # Find the tool by item_id and append arguments
            for tool in scope._response_tools:
                if tool.get("id") == item_id:
                    tool["arguments"] += delta
                    break

    elif chunked.get("type") == "response.function_call_arguments.done":
        # Tool arguments complete
        if hasattr(scope, "_response_tools") and scope._response_tools:
            item_id = chunked.get("item_id", "")
            final_arguments = chunked.get("arguments", "")

            # Update the tool with final arguments
            for tool in scope._response_tools:
                if tool.get("id") == item_id:
                    tool["arguments"] = final_arguments
                    break

    elif chunked.get("type") == "response.output_item.done":
        # Tool call item complete
        if hasattr(scope, "_response_tools") and scope._response_tools:
            item = chunked.get("item", {})
            item_id = item.get("id", "")

            # Update the tool with final status and data
            for tool in scope._response_tools:
                if tool.get("id") == item_id:
                    tool.update(
                        {
                            "call_id": item.get("call_id", tool.get("call_id", "")),
                            "name": item.get("name", tool.get("name", "")),
                            "arguments": item.get(
                                "arguments", tool.get("arguments", "")
                            ),
                            "status": item.get("status", "completed"),
                        }
                    )
                    break

    # A stream ends on response.completed, response.incomplete (e.g. when
    # max_output_tokens is reached) or response.failed; each carries the
    # final response with its status and usage.
    elif chunked.get("type") in (
        "response.completed",
        "response.incomplete",
        "response.failed",
    ):
        response_data = chunked.get("response") or {}
        scope._response_id = response_data.get("id") or scope._response_id
        scope._response_model = response_data.get("model") or scope._response_model
        scope._finish_reason = response_data.get("status")
        instructions_raw = response_data.get("instructions")
        scope._instructions = (
            [{"type": "text", "content": instructions_raw}]
            if instructions_raw
            else None
        )

        usage = response_data.get("usage")
        usage = usage if isinstance(usage, dict) else {}
        input_tokens = usage.get("input_tokens")
        output_tokens = usage.get("output_tokens")
        if input_tokens is not None:
            scope._input_tokens = input_tokens
            scope._input_tokens_reported = True
        if output_tokens is not None:
            scope._output_tokens = output_tokens
            scope._output_tokens_reported = True

        # Handle reasoning tokens
        scope._reasoning_tokens = extract_reasoning_tokens(
            usage, "output_tokens_details"
        )

        # Cached tokens (OTel: gen_ai.usage.cache_read.input_tokens)
        # Cache writes (OTel: gen_ai.usage.cache_creation.input_tokens)
        input_tokens_details = usage.get("input_tokens_details", {}) or {}
        if not isinstance(input_tokens_details, dict):
            input_tokens_details = {}
        scope._cache_read_input_tokens = (
            input_tokens_details.get("cached_tokens", 0) or 0
        )
        scope._cache_creation_input_tokens = (
            input_tokens_details.get("cache_write_tokens", 0) or 0
        )


def common_response_logic(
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
    Process responses API request and generate Telemetry
    """

    scope._end_time = time.time()
    if len(scope._timestamps) > 1:
        scope._tbt = calculate_tbt(scope._timestamps)

    # For responses API, format input using the same function as chat completions
    input_data = scope._kwargs.get("input", "")
    prompt = format_content(input_data)
    request_model = scope._kwargs.get("model", "gpt-4o")

    # Calculate reported token counts independently; estimate only missing sides.
    input_tokens_reported = getattr(scope, "_input_tokens_reported", False)
    output_tokens_reported = getattr(scope, "_output_tokens_reported", False)
    input_tokens = (
        scope._input_tokens if input_tokens_reported else general_tokens(prompt)
    )
    output_tokens = (
        scope._output_tokens
        if output_tokens_reported
        else general_tokens(scope._llmresponse)
    )
    cost_reported = input_tokens_reported and output_tokens_reported

    # OpenAI reports prompt_tokens inclusive of cached (cache read) tokens and
    # cache_write_tokens, so flag the prompt tokens as cache-inclusive.
    cost = get_chat_model_cost(
        request_model,
        pricing_info,
        input_tokens,
        output_tokens,
        cache_read_tokens=getattr(scope, "_cache_read_input_tokens", 0) or 0,
        cache_creation_tokens=getattr(scope, "_cache_creation_input_tokens", 0) or 0,
        prompt_tokens_include_cache=True,
    )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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

    # OpenAI-specific API type attribute (TIER 2: OpenAI-Specific Semconv)
    scope._span.set_attribute(
        SemanticConvention.OPENAI_API_TYPE,
        "responses",  # Responses API type
    )

    # Span Attributes for Request parameters specific to responses API
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE,
        handle_not_given(scope._kwargs.get("temperature"), 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TOP_P,
        handle_not_given(scope._kwargs.get("top_p"), 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        handle_not_given(scope._kwargs.get("max_output_tokens"), -1),
    )

    # Reasoning parameters
    reasoning = scope._kwargs.get("reasoning", {})
    if reasoning:
        if reasoning.get("effort"):
            scope._span.set_attribute(
                "gen_ai.request.reasoning_effort", reasoning.get("effort")
            )

    # OpenAI: response.service_tier (from response); request.service_tier (from request when not 'auto')
    if hasattr(scope, "_service_tier") and scope._service_tier:
        scope._span.set_attribute(
            SemanticConvention.OPENAI_RESPONSE_SERVICE_TIER, scope._service_tier
        )
    req_tier = handle_not_given(scope._kwargs.get("service_tier"))
    if req_tier and str(req_tier) != "auto":
        scope._span.set_attribute(
            SemanticConvention.OPENAI_REQUEST_SERVICE_TIER, str(req_tier)
        )
    # gen_ai.request.choice.count when n != 1
    n_choices = handle_not_given(scope._kwargs.get("n"), 1)
    if n_choices != 1:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT, int(n_choices)
        )

    # Span Attributes for Response parameters
    if scope._response_id:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_ID, scope._response_id
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON, [scope._finish_reason]
    )
    scope._span.set_attribute(SemanticConvention.GEN_AI_OUTPUT_TYPE, "text")

    # Span Attributes for Tools (responses API structure) - optimized
    if hasattr(scope, "_response_tools") and scope._response_tools:
        tools = (
            scope._response_tools
            if isinstance(scope._response_tools, list)
            else [scope._response_tools]
        )

        names, ids, args = (
            zip(
                *[
                    (
                        t.get("name", ""),
                        str(t.get("call_id", "")),  # Use call_id for responses API
                        str(t.get("arguments", "")),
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
        if capture_message_content:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_TOOL_ARGS, ", ".join(filter(None, args))
            )

    # Built-in tool attributes (Responses API)
    if hasattr(scope, "_built_in_tools") and scope._built_in_tools:
        tool_types = [t["type"] for t in scope._built_in_tools]
        scope._span.set_attribute(
            SemanticConvention.OPENAI_RESPONSE_BUILT_IN_TOOLS,
            ", ".join(tool_types),
        )
        scope._span.set_attribute(
            SemanticConvention.OPENAI_RESPONSE_BUILT_IN_TOOL_COUNT,
            len(scope._built_in_tools),
        )

    if (
        hasattr(scope, "_web_search_citations_count")
        and scope._web_search_citations_count > 0
    ):
        scope._span.set_attribute(
            SemanticConvention.OPENAI_RESPONSE_WEB_SEARCH_CITATIONS_COUNT,
            scope._web_search_citations_count,
        )

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS_REPORTED, input_tokens_reported
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS_REPORTED, output_tokens_reported
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_COST_REPORTED, cost_reported
    )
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

    # Reasoning tokens. OTel: gen_ai.usage.reasoning.output_tokens is a subset
    # of gen_ai.usage.output_tokens (already set above), so it is recorded as a
    # separate attribute and never added on top of the output total. Missing
    # details surface as unknown (marker false), never as a guessed 0.
    if hasattr(scope, "_reasoning_tokens"):
        set_reasoning_subset_attributes(
            scope._span, output_tokens, scope._reasoning_tokens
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

    # Always extract instructions/tools so the agent version hash can be
    # computed even when content capture is disabled.
    responses_tool_defs = build_tool_definitions(scope._kwargs.get("tools"))
    responses_instructions = getattr(scope, "_instructions", None)
    responses_version_extras = apply_agent_version_attributes(
        scope._span,
        system_instructions=responses_instructions,
        tool_definitions=responses_tool_defs,
        primary_model=scope._response_model or request_model,
        runtime_config={
            "temperature": handle_not_given(scope._kwargs.get("temperature"), 1.0),
            "top_p": handle_not_given(scope._kwargs.get("top_p"), 1.0),
            "max_tokens": handle_not_given(scope._kwargs.get("max_output_tokens"), -1),
            "provider": SemanticConvention.GEN_AI_SYSTEM_OPENAI,
        },
        providers=[SemanticConvention.GEN_AI_SYSTEM_OPENAI],
    )

    # Build messages regardless of capture so the inference event below can
    # still emit metadata.
    input_msgs = build_input_messages(input_data)
    output_msgs = build_output_messages(
        scope._llmresponse,
        scope._finish_reason,
        scope._response_tools if hasattr(scope, "_response_tools") else None,
    )

    if capture_message_content:
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)
        if responses_instructions:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
                json.dumps(responses_instructions),
            )
        # gen_ai.tool.definitions (Responses API also accepts a top-level
        # `tools` array — mix of function-tool definitions and built-in hosted
        # tools). Emit on the span for non-event consumers.
        if responses_tool_defs:
            try:
                scope._span.set_attribute(
                    SemanticConvention.GEN_AI_TOOL_DEFINITIONS,
                    json.dumps(responses_tool_defs),
                )
            except (TypeError, ValueError):
                pass

    # Emit inference event independently of content capture.
    if event_provider:
        try:
            extra = {
                "response_id": scope._response_id,
                "finish_reasons": [scope._finish_reason],
                "output_type": "text",
                "temperature": handle_not_given(scope._kwargs.get("temperature"), 1.0),
                "max_tokens": handle_not_given(
                    scope._kwargs.get("max_output_tokens"), -1
                ),
                "top_p": handle_not_given(scope._kwargs.get("top_p"), 1.0),
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS_REPORTED: input_tokens_reported,
                SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS_REPORTED: output_tokens_reported,
                SemanticConvention.GEN_AI_USAGE_COST_REPORTED: cost_reported,
                "cache_read_input_tokens": getattr(
                    scope, "_cache_read_input_tokens", 0
                ),
                "cache_creation_input_tokens": getattr(
                    scope, "_cache_creation_input_tokens", 0
                ),
                **responses_version_extras,
            }
            if capture_message_content and responses_instructions:
                extra["system_instructions"] = responses_instructions
            emit_inference_event(
                event_provider=event_provider,
                operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
                request_model=request_model,
                response_model=scope._response_model,
                input_messages=input_msgs if capture_message_content else [],
                output_messages=output_msgs if capture_message_content else [],
                tool_definitions=responses_tool_defs,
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
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
            scope._server_address,
            scope._server_port,
            request_model,
            scope._response_model,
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
            input_tokens_reported=input_tokens_reported,
            output_tokens_reported=output_tokens_reported,
            cost_reported=cost_reported,
        )


def process_streaming_response_response(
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
    Process streaming responses API response and generate telemetry.
    """

    common_response_logic(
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


def process_response_response(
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
    Process non-streaming responses API response and generate telemetry.
    """

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span

    # Extract content from responses API structure with reasoning support
    output = response_dict.get("output", [])
    scope._llmresponse = ""
    scope._response_tools = None

    if output:
        # Find the message item in the output array (might not be first if reasoning is present)
        message_item = None
        for item in output:
            if item.get("type") == "message":
                message_item = item
                break
            if item.get("type") == "function_call":
                # Handle tool call
                scope._response_tools = [
                    {
                        "id": item.get("id", ""),
                        "call_id": item.get("call_id", ""),
                        "name": item.get("name", ""),
                        "type": item.get("type", "function_call"),
                        "arguments": item.get("arguments", ""),
                        "status": item.get("status", ""),
                    }
                ]

        # Extract content from message item if found
        if message_item:
            content = message_item.get("content", [])
            if content and len(content) > 0:
                scope._llmresponse = content[0].get("text", "")

        # Track built-in tool calls from Responses API
        built_in_tools = []
        web_search_citations_count = 0
        for item in output:
            item_type = item.get("type", "")
            if item_type == "web_search_call":
                built_in_tools.append(
                    {
                        "type": "web_search",
                        "id": item.get("id", ""),
                        "status": item.get("status", ""),
                    }
                )
            elif item_type == "file_search_call":
                results = item.get("results", [])
                built_in_tools.append(
                    {
                        "type": "file_search",
                        "id": item.get("id", ""),
                        "status": item.get("status", ""),
                        "results_count": len(results),
                    }
                )
            elif item_type == "code_interpreter_call":
                built_in_tools.append(
                    {
                        "type": "code_interpreter",
                        "id": item.get("id", ""),
                        "status": item.get("status", ""),
                    }
                )
            elif item_type == "computer_use_call":
                built_in_tools.append(
                    {
                        "type": "computer_use",
                        "id": item.get("id", ""),
                        "status": item.get("status", ""),
                    }
                )
            elif item_type == "message":
                for content_part in item.get("content", []):
                    for annotation in content_part.get("annotations", []):
                        if annotation.get("type") == "url_citation":
                            web_search_citations_count += 1
        scope._built_in_tools = built_in_tools
        scope._web_search_citations_count = web_search_citations_count

    scope._response_id = response_dict.get("id", "")
    scope._response_model = response_dict.get("model", "")

    # Handle token usage including reasoning tokens and cached tokens
    usage = response_dict.get("usage")
    usage = usage if isinstance(usage, dict) else {}
    input_tokens = usage.get("input_tokens")
    output_tokens = usage.get("output_tokens")
    if input_tokens is not None:
        scope._input_tokens = input_tokens
        scope._input_tokens_reported = True
    if output_tokens is not None:
        scope._output_tokens = output_tokens
        scope._output_tokens_reported = True

    scope._reasoning_tokens = extract_reasoning_tokens(
        usage, "output_tokens_details"
    )

    input_tokens_details = usage.get("input_tokens_details", {}) or {}
    if not isinstance(input_tokens_details, dict):
        input_tokens_details = {}
    scope._cache_read_input_tokens = input_tokens_details.get("cached_tokens", 0) or 0
    scope._cache_creation_input_tokens = (
        input_tokens_details.get("cache_write_tokens", 0) or 0
    )

    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs
    scope._service_tier = response_dict.get("service_tier", "default")
    scope._finish_reason = response_dict.get("status", "completed")
    # Responses API: top-level instructions -> gen_ai.system_instructions
    instructions_raw = response_dict.get("instructions")
    scope._instructions = (
        [{"type": "text", "content": instructions_raw}] if instructions_raw else None
    )

    common_response_logic(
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

    # Format messages for chat operations
    if hasattr(scope, "_operation_type") and scope._operation_type == "responses":
        # Handle responses API input format using format_content
        input_data = scope._kwargs.get("input", "")
        prompt = format_content(input_data)
    else:
        # Handle standard chat format
        prompt = format_content(scope._kwargs.get("messages", []))

    request_model = scope._kwargs.get("model", "gpt-4o")

    # Calculate reported token counts independently; estimate only missing sides.
    input_tokens_reported = getattr(scope, "_input_tokens_reported", False)
    output_tokens_reported = getattr(scope, "_output_tokens_reported", False)
    input_tokens = (
        scope._input_tokens if input_tokens_reported else general_tokens(prompt)
    )
    output_tokens = (
        scope._output_tokens
        if output_tokens_reported
        else general_tokens(scope._llmresponse)
    )
    cost_reported = input_tokens_reported and output_tokens_reported

    # OpenAI reports prompt_tokens inclusive of cached (cache read) tokens and
    # cache_write_tokens, so flag the prompt tokens as cache-inclusive.
    cost = get_chat_model_cost(
        request_model,
        pricing_info,
        input_tokens,
        output_tokens,
        cache_read_tokens=getattr(scope, "_cache_read_input_tokens", 0) or 0,
        cache_creation_tokens=getattr(scope, "_cache_creation_input_tokens", 0) or 0,
        prompt_tokens_include_cache=True,
    )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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

    # OpenAI-specific API type attribute (TIER 2: OpenAI-Specific Semconv)
    scope._span.set_attribute(
        SemanticConvention.OPENAI_API_TYPE,
        "chat_completions",  # Chat API type
    )

    # Span Attributes for Request parameters
    seed_value = handle_not_given(scope._kwargs.get("seed"))
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_SEED,
        int(seed_value) if seed_value else 0,
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        handle_not_given(scope._kwargs.get("frequency_penalty"), 0.0),
    )
    max_tokens = handle_not_given(scope._kwargs.get("max_tokens"))
    if max_tokens is not None:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
            max_tokens,
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
        handle_not_given(scope._kwargs.get("presence_penalty"), 0.0),
    )
    stop_sequences = handle_not_given(scope._kwargs.get("stop"))
    if stop_sequences:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
            stop_sequences,
        )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE,
        handle_not_given(scope._kwargs.get("temperature"), 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_TOP_P,
        handle_not_given(scope._kwargs.get("top_p"), 1.0),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_USER,
        handle_not_given(scope._kwargs.get("user"), ""),
    )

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

    # OpenAI-specific attributes
    if hasattr(scope, "_system_fingerprint") and scope._system_fingerprint:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_SYSTEM_FINGERPRINT,
            scope._system_fingerprint,
        )
    if hasattr(scope, "_service_tier") and scope._service_tier:
        scope._span.set_attribute(
            SemanticConvention.OPENAI_RESPONSE_SERVICE_TIER, scope._service_tier
        )
    req_tier = handle_not_given(scope._kwargs.get("service_tier"))
    if req_tier and str(req_tier) != "auto":
        scope._span.set_attribute(
            SemanticConvention.OPENAI_REQUEST_SERVICE_TIER, str(req_tier)
        )
    n_choices = handle_not_given(scope._kwargs.get("n"), 1)
    if n_choices != 1:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT, int(n_choices)
        )

    # Span Attributes for Tools - optimized
    if hasattr(scope, "_tools") and scope._tools:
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
        if capture_message_content:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_TOOL_ARGS, ", ".join(filter(None, args))
            )

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS_REPORTED, input_tokens_reported
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS_REPORTED, output_tokens_reported
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_COST_REPORTED, cost_reported
    )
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

    # Reasoning tokens (OTel: gen_ai.usage.reasoning.output_tokens is a subset
    # of gen_ai.usage.output_tokens above, so it is recorded separately and
    # never added on top of the output total / token-usage metric). Missing
    # details surface as unknown (marker false), never as a guessed 0.
    if hasattr(scope, "_reasoning_tokens"):
        set_reasoning_subset_attributes(
            scope._span, output_tokens, scope._reasoning_tokens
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

    # Always extract messages/tools so the agent version hash can be computed
    # even when content capture is disabled. We never set the raw content as
    # span attributes outside the capture block.
    chat_messages = scope._kwargs.get("messages", [])
    system_instr = build_system_instructions_from_messages(chat_messages)
    tool_defs = build_tool_definitions(scope._kwargs.get("tools"))

    version_extras = apply_agent_version_attributes(
        scope._span,
        system_instructions=system_instr,
        tool_definitions=tool_defs,
        primary_model=scope._response_model or request_model,
        runtime_config={
            "temperature": handle_not_given(scope._kwargs.get("temperature"), 1.0),
            "top_p": handle_not_given(scope._kwargs.get("top_p"), 1.0),
            "max_tokens": handle_not_given(scope._kwargs.get("max_tokens")),
            "provider": SemanticConvention.GEN_AI_SYSTEM_OPENAI,
        },
        providers=[SemanticConvention.GEN_AI_SYSTEM_OPENAI],
    )

    # Build input/output messages regardless of capture so the inference
    # event below can still emit metadata (token counts, finish reason,
    # version hash, etc.). Message *bodies* are dropped if content capture
    # is off; emitting the event itself is independent of that switch.
    if hasattr(scope, "_operation_type") and scope._operation_type == "responses":
        input_data = scope._kwargs.get("input", "")
        input_msgs = build_input_messages(input_data)
    else:
        input_msgs = build_input_messages(scope._kwargs.get("messages", []))
    output_msgs = build_output_messages(
        scope._llmresponse,
        scope._finish_reason,
        scope._tools if hasattr(scope, "_tools") else None,
    )

    # Span Attributes for Content (OTel: array structure for
    # gen_ai.input.messages / gen_ai.output.messages) — only when content
    # capture is enabled.
    if capture_message_content:
        _set_span_messages_as_array(scope._span, input_msgs, output_msgs)
        if hasattr(scope, "_reasoning_content") and scope._reasoning_content:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_CONTENT_REASONING,
                scope._reasoning_content,
            )
        if system_instr:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
                json.dumps(system_instr),
            )

    # Emit inference event independently of content capture so that
    # `openlit.agent.version_hash`, `gen_ai.agent.version`, token counts,
    # latency, etc. always make it to the event stream. Match the TS SDK,
    # which has always emitted events when an event provider is configured.
    if event_provider:
        try:
            extra = {
                "response_id": scope._response_id,
                "finish_reasons": [scope._finish_reason],
                "output_type": "text"
                if isinstance(scope._llmresponse, str)
                else "json",
                "temperature": handle_not_given(scope._kwargs.get("temperature"), 1.0),
                "max_tokens": handle_not_given(scope._kwargs.get("max_tokens")),
                "top_p": handle_not_given(scope._kwargs.get("top_p"), 1.0),
                "frequency_penalty": handle_not_given(
                    scope._kwargs.get("frequency_penalty"), 0.0
                ),
                "presence_penalty": handle_not_given(
                    scope._kwargs.get("presence_penalty"), 0.0
                ),
                "stop_sequences": handle_not_given(scope._kwargs.get("stop")),
                "seed": int(handle_not_given(scope._kwargs.get("seed"), 0))
                if handle_not_given(scope._kwargs.get("seed"))
                else None,
                "choice_count": scope._kwargs.get("n", 1),
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS_REPORTED: input_tokens_reported,
                SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS_REPORTED: output_tokens_reported,
                SemanticConvention.GEN_AI_USAGE_COST_REPORTED: cost_reported,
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
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
            scope._server_address,
            scope._server_port,
            request_model,
            scope._response_model,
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
            input_tokens_reported=input_tokens_reported,
            output_tokens_reported=output_tokens_reported,
            cost_reported=cost_reported,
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
    **kwargs,
):
    """
    Process non-streaming chat response and generate telemetry.
    """

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span
    scope._llmresponse = " ".join(
        (choice.get("message", {}).get("content") or "")
        for choice in response_dict.get("choices", [])
    )
    reasoning_parts = [
        extract_reasoning_content(choice.get("message", {}))
        for choice in response_dict.get("choices", [])
    ]
    reasoning_content = " ".join(part for part in reasoning_parts if part)
    if reasoning_content:
        scope._reasoning_content = reasoning_content
    scope._response_id = response_dict.get("id", "")
    scope._response_model = response_dict.get("model", "")
    usage = response_dict.get("usage")
    usage = usage if isinstance(usage, dict) else {}
    input_tokens = usage.get("prompt_tokens")
    output_tokens = usage.get("completion_tokens")
    if input_tokens is not None:
        scope._input_tokens = input_tokens
        scope._input_tokens_reported = True
    if output_tokens is not None:
        scope._output_tokens = output_tokens
        scope._output_tokens_reported = True

    # OpenAI chat completions report reasoning tokens under
    # usage.completion_tokens_details.reasoning_tokens (o1/o3 family). These are
    # a subset of completion_tokens, which already includes them.
    scope._reasoning_tokens = extract_reasoning_tokens(
        usage, "completion_tokens_details"
    )

    # Extract cache tokens (OpenAI prompt caching)
    prompt_tokens_details = usage.get("prompt_tokens_details", {}) or {}
    if not isinstance(prompt_tokens_details, dict):
        prompt_tokens_details = {}
    scope._cache_read_input_tokens = prompt_tokens_details.get("cached_tokens", 0) or 0
    scope._cache_creation_input_tokens = (
        prompt_tokens_details.get("cache_write_tokens", 0) or 0
    )

    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs
    scope._system_fingerprint = response_dict.get("system_fingerprint", "")
    scope._service_tier = response_dict.get("service_tier", "auto")
    scope._finish_reason = (
        str(response_dict.get("choices", [])[0].get("finish_reason", ""))
        if response_dict.get("choices")
        else ""
    )

    # Handle operation type for responses API
    if kwargs.get("_operation_type") == "responses":
        scope._operation_type = "responses"

    # Handle tool calls
    if kwargs.get("tools"):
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


def common_embedding_logic(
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
    Common logic for processing embedding operations.
    """

    # Calculate cost
    cost = get_embed_model_cost(request_model, pricing_info, scope._input_tokens)

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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
        SemanticConvention.GEN_AI_REQUEST_ENCODING_FORMATS,
        [handle_not_given(scope._kwargs.get("encoding_format"), "float")],
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_USER,
        handle_not_given(scope._kwargs.get("user"), ""),
    )
    # gen_ai.embeddings.dimension.count (from request or response when available)
    dim_count = handle_not_given(scope._kwargs.get("dimensions"))
    if dim_count is None and getattr(scope, "_embedding_dimension", None) is not None:
        dim_count = scope._embedding_dimension
    if dim_count is not None:
        try:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_EMBEDDINGS_DIMENSION_COUNT, int(dim_count)
            )
        except (TypeError, ValueError):
            pass

    # Span Attributes for Cost and Tokens
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, scope._input_tokens
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE, scope._input_tokens
    )
    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

    # Span Attributes for Content (OTel: array structure for gen_ai.input.messages)
    if capture_message_content:
        input_data = scope._kwargs.get("input", "")
        if isinstance(input_data, list):
            input_msgs = [
                {"role": "user", "parts": [{"type": "text", "content": str(item)}]}
                for item in input_data
            ]
        else:
            input_msgs = [
                {
                    "role": "user",
                    "parts": [{"type": "text", "content": str(input_data)}],
                }
            ]
        _set_span_messages_as_array(scope._span, input_msgs, None)

        # Emit inference event
        if event_provider:
            try:
                emit_inference_event(
                    event_provider=event_provider,
                    operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
                    request_model=request_model,
                    response_model=request_model,
                    input_messages=input_msgs,
                    output_messages=None,  # Embeddings don't have text output
                    tool_definitions=None,
                    server_address=scope._server_address,
                    server_port=scope._server_port,
                    input_tokens=scope._input_tokens,
                )
            except Exception as e:
                logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    scope._span.set_status(Status(StatusCode.OK))

    # Record metrics
    if not disable_metrics:
        record_embedding_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING,
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
            scope._server_address,
            scope._server_port,
            request_model,
            request_model,
            environment,
            application_name,
            scope._start_time,
            scope._end_time,
            scope._input_tokens,
            cost,
        )


def common_image_logic(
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
    Common logic for processing image operations.
    """

    # Calculate cost
    images = scope._response_dict.get("data")
    image_count = (
        len(images)
        if images is not None
        else handle_not_given(scope._kwargs.get("n"), 1)
    )
    cost = image_count * get_image_model_cost(
        request_model,
        pricing_info,
        scope._kwargs.get("size", "1024x1024"),
        scope._kwargs.get("quality", "standard"),
    )

    # Common Span Attributes
    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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
        SemanticConvention.GEN_AI_REQUEST_IMAGE_SIZE,
        handle_not_given(scope._kwargs.get("size"), "1024x1024"),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_IMAGE_QUALITY,
        handle_not_given(scope._kwargs.get("quality"), "standard"),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_USER,
        handle_not_given(scope._kwargs.get("user"), ""),
    )

    # Extract response data
    response_dict = scope._response_dict
    images_data = response_dict.get("data", [])
    response_created = response_dict.get("created")
    response_size = response_dict.get("size")
    response_quality = response_dict.get("quality")
    response_output_format = response_dict.get("output_format")

    # Span Attributes for Response
    if response_created:
        scope._span.set_attribute(
            SemanticConvention.GEN_AI_RESPONSE_ID, str(response_created)
        )

    # Process image data and collect URLs/base64 content
    if images_data:
        # Collect image URLs or base64 content
        image_contents = []

        for image in images_data:
            # Collect image content (URL or base64)
            if image.get("url"):
                image_contents.append(image["url"])
            elif image.get("b64_json"):
                # For base64, we typically dont want to store the full content in spans
                # Just indicate its base64 format
                image_contents.append("[base64_image_data]")

        # Set image response data using semantic conventions
        if image_contents:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_RESPONSE_IMAGE, image_contents
            )

    # Response-level attributes if different from request
    if response_size:
        scope._span.set_attribute("gen_ai.response.image_size", response_size)
    if response_quality:
        scope._span.set_attribute("gen_ai.response.image_quality", response_quality)
    if response_output_format:
        scope._span.set_attribute(
            "gen_ai.response.output_format", response_output_format
        )

    # Span Attributes for Cost
    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

    # Span Attributes for Content (OTel: array structure)
    if capture_message_content:
        prompt = scope._kwargs.get("prompt", "")
        input_msgs = (
            [{"role": "user", "parts": [{"type": "text", "content": prompt}]}]
            if prompt
            else []
        )
        output_msgs = []

        # Collect and set revised prompts if available
        if images_data:
            revised_prompts = []
            for image in images_data:
                if image.get("revised_prompt"):
                    revised_prompts.append(image["revised_prompt"])

            # Set revised prompts as span attribute if any were found
            if revised_prompts:
                scope._span.set_attribute(
                    SemanticConvention.GEN_AI_CONTENT_REVISED_PROMPT, revised_prompts
                )

            # Build output messages with revised prompts as text parts
            for image in images_data:
                parts = []
                if image.get("revised_prompt"):
                    parts.append({"type": "text", "content": image["revised_prompt"]})
                if image.get("url"):
                    parts.append(
                        {
                            "type": "uri",
                            "modality": "image",
                            "uri": image["url"],
                        }
                    )
                if parts:
                    output_msgs.append(
                        {
                            "role": "assistant",
                            "parts": parts,
                            "finish_reason": "stop",
                        }
                    )
        _set_span_messages_as_array(
            scope._span, input_msgs, output_msgs if output_msgs else None
        )

        if event_provider:
            try:
                emit_inference_event(
                    event_provider=event_provider,
                    operation_name=SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
                    request_model=request_model,
                    response_model=request_model,
                    input_messages=input_msgs,
                    output_messages=output_msgs if output_msgs else None,
                    tool_definitions=None,
                    server_address=scope._server_address,
                    server_port=scope._server_port,
                    response_id=str(response_created) if response_created else None,
                    output_type="image",
                    choice_count=scope._kwargs.get("n", 1),
                )
            except Exception as e:
                logger.warning("Failed to emit inference event: %s", e, exc_info=True)

    scope._span.set_status(Status(StatusCode.OK))

    # Record metrics
    if not disable_metrics:
        record_image_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_IMAGE,
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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
        handle_not_given(scope._kwargs.get("voice"), "alloy"),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_AUDIO_RESPONSE_FORMAT,
        handle_not_given(scope._kwargs.get("response_format"), "mp3"),
    )
    scope._span.set_attribute(
        SemanticConvention.GEN_AI_REQUEST_AUDIO_SPEED,
        handle_not_given(scope._kwargs.get("speed"), 1.0),
    )

    # Span Attributes for Cost
    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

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
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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
    Process embedding response and generate telemetry.
    """

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = time.time()
    scope._span = span
    usage = response_dict.get("usage") or {}
    scope._input_tokens = usage.get("prompt_tokens", 0)
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs
    # gen_ai.embeddings.dimension.count from response when not in request
    data = response_dict.get("data", [])
    if data and isinstance(data[0], dict) and data[0].get("embedding"):
        scope._embedding_dimension = len(data[0]["embedding"])
    else:
        scope._embedding_dimension = None

    common_embedding_logic(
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


def process_image_response(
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
    Process image generation response and generate telemetry.
    """

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = end_time
    scope._span = span
    scope._timestamps = []
    scope._ttft, scope._tbt = scope._end_time - scope._start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs
    scope._response_dict = response_dict

    common_image_logic(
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
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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

    scope._span.set_attribute(SemanticConvention.GEN_AI_USAGE_COST, cost)

    if capture_message_content:
        file_obj = scope._kwargs.get("file")
        file_name = getattr(file_obj, "name", "unknown") if file_obj else "unknown"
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
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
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
    """Process audio transcription response and generate telemetry."""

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


def process_moderation_response(
    response,
    request_model,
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
    """Process moderation response and generate telemetry."""

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = end_time
    scope._span = span
    scope._timestamps = []
    scope._ttft, scope._tbt = end_time - start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    common_span_attributes(
        scope,
        SemanticConvention.GEN_AI_OPERATION_TYPE_MODERATION,
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
        server_address,
        server_port,
        request_model,
        request_model,
        environment,
        application_name,
        False,
        0,
        scope._ttft,
        version,
    )

    scope._span.set_attribute(
        SemanticConvention.GEN_AI_RESPONSE_ID, response_dict.get("id", "")
    )

    results = response_dict.get("results", [])
    if results:
        first_result = results[0]
        flagged = first_result.get("flagged", False)
        scope._span.set_attribute(SemanticConvention.GEN_AI_MODERATION_FLAGGED, flagged)

        categories = first_result.get("categories", {})
        flagged_categories = [cat for cat, val in categories.items() if val]
        if flagged_categories:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_MODERATION_CATEGORIES,
                json.dumps(flagged_categories),
            )

        category_scores = first_result.get("category_scores", {})
        if flagged_categories:
            top_scores = {
                cat: category_scores.get(cat, 0) for cat in flagged_categories
            }
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_MODERATION_CATEGORY_SCORES,
                json.dumps(top_scores),
            )

    if capture_message_content:
        input_data = kwargs.get("input", "")
        if isinstance(input_data, str):
            input_msgs = [
                {"role": "user", "parts": [{"type": "text", "content": input_data}]}
            ]
        elif isinstance(input_data, list):
            input_msgs = [
                {"role": "user", "parts": [{"type": "text", "content": str(item)}]}
                for item in input_data
            ]
        else:
            input_msgs = []
        _set_span_messages_as_array(scope._span, input_msgs, None)

    scope._span.set_status(Status(StatusCode.OK))

    if not disable_metrics:
        record_completion_metrics(
            metrics,
            SemanticConvention.GEN_AI_OPERATION_TYPE_MODERATION,
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
            server_address,
            server_port,
            request_model,
            request_model,
            environment,
            application_name,
            start_time,
            end_time,
            0,
            0,
            0,
            None,
            None,
        )

    return response


def process_lightweight_response(
    response,
    operation_type,
    request_model,
    server_port,
    server_address,
    environment,
    application_name,
    metrics,
    start_time,
    end_time,
    span,
    disable_metrics=False,
    version="1.0.0",
    **kwargs,
):
    """
    Generic lightweight processor for infrastructure/CRUD APIs.
    Used by batch, fine-tuning, vector stores, files, video, conversations,
    responses.retrieve/cancel, and chat messages list endpoints.
    Extracts response data and sets span attributes.
    """

    scope = type("GenericScope", (), {})()
    response_dict = response_as_dict(response)

    scope._start_time = start_time
    scope._end_time = end_time
    scope._span = span
    scope._timestamps = []
    scope._ttft, scope._tbt = end_time - start_time, 0
    scope._server_address, scope._server_port = server_address, server_port
    scope._kwargs = kwargs

    common_span_attributes(
        scope,
        operation_type,
        SemanticConvention.GEN_AI_SYSTEM_OPENAI,
        server_address,
        server_port,
        request_model,
        request_model,
        environment,
        application_name,
        False,
        0,
        scope._ttft,
        version,
    )

    response_id = response_dict.get("id", "")
    if response_id:
        scope._span.set_attribute(SemanticConvention.GEN_AI_RESPONSE_ID, response_id)

    status = response_dict.get("status", "")
    if status:
        scope._span.set_attribute("gen_ai.response.status", status)

    resp_model = response_dict.get("model", "")
    if resp_model:
        scope._span.set_attribute(SemanticConvention.GEN_AI_RESPONSE_MODEL, resp_model)

    if operation_type == SemanticConvention.GEN_AI_OPERATION_TYPE_BATCH:
        if response_dict.get("endpoint"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_BATCH_ENDPOINT,
                response_dict["endpoint"],
            )
        if response_dict.get("input_file_id"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_BATCH_INPUT_FILE_ID,
                response_dict["input_file_id"],
            )
        if response_dict.get("output_file_id"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_BATCH_OUTPUT_FILE_ID,
                response_dict["output_file_id"],
            )
        request_counts = response_dict.get("request_counts", {})
        if request_counts:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_BATCH_REQUEST_COUNTS_TOTAL,
                request_counts.get("total", 0),
            )
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_BATCH_REQUEST_COUNTS_COMPLETED,
                request_counts.get("completed", 0),
            )
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_BATCH_REQUEST_COUNTS_FAILED,
                request_counts.get("failed", 0),
            )
        usage = response_dict.get("usage", {})
        if usage:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
                usage.get("input_tokens", 0),
            )
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
                usage.get("output_tokens", 0),
            )

    elif operation_type == SemanticConvention.GEN_AI_OPERATION_TYPE_FINE_TUNING:
        if response_dict.get("fine_tuned_model"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FINE_TUNING_FINE_TUNED_MODEL,
                response_dict["fine_tuned_model"],
            )
        if response_dict.get("training_file"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FINE_TUNING_TRAINING_FILE,
                response_dict["training_file"],
            )
        if response_dict.get("trained_tokens"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FINE_TUNING_TRAINED_TOKENS,
                response_dict["trained_tokens"],
            )
        hyperparams = response_dict.get("hyperparameters", {})
        if hyperparams:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FINE_TUNING_HYPERPARAMETERS,
                json.dumps(hyperparams),
            )

    elif operation_type == SemanticConvention.GEN_AI_OPERATION_TYPE_FILE:
        if response_dict.get("filename"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FILE_FILENAME,
                response_dict["filename"],
            )
        if response_dict.get("purpose"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FILE_PURPOSE, response_dict["purpose"]
            )
        if response_dict.get("bytes"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_FILE_BYTES, response_dict["bytes"]
            )

    elif operation_type == SemanticConvention.GEN_AI_OPERATION_TYPE_VIDEO:
        if response_dict.get("size"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_VIDEO_SIZE, response_dict["size"]
            )
        if response_dict.get("seconds"):
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_OPENAI_VIDEO_SECONDS,
                str(response_dict["seconds"]),
            )

    elif operation_type == SemanticConvention.GEN_AI_OPERATION_TYPE_VECTORDB:
        data = response_dict.get("data", [])
        if data:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_VECTORDB_SEARCH_RESULTS_COUNT, len(data)
            )
            scores = [
                item.get("score", 0) for item in data[:5] if isinstance(item, dict)
            ]
            if scores:
                scope._span.set_attribute(
                    SemanticConvention.GEN_AI_VECTORDB_SEARCH_TOP_SCORES,
                    json.dumps(scores),
                )
        search_query = kwargs.get("query", "")
        if search_query:
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_VECTORDB_SEARCH_QUERY, str(search_query)
            )

    if operation_type == SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT:
        usage = response_dict.get("usage", {})
        if usage:
            input_tokens = usage.get("input_tokens", 0)
            output_tokens = usage.get("output_tokens", 0)
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, input_tokens
            )
            scope._span.set_attribute(
                SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, output_tokens
            )

    scope._span.set_status(Status(StatusCode.OK))

    if not disable_metrics:
        record_completion_metrics(
            metrics,
            operation_type,
            SemanticConvention.GEN_AI_SYSTEM_OPENAI,
            server_address,
            server_port,
            request_model,
            request_model,
            environment,
            application_name,
            start_time,
            end_time,
            0,
            0,
            0,
            None,
            None,
        )

    return response
