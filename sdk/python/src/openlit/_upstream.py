"""What the conventions have and ``opentelemetry-util-genai`` does not yet.

It is added to that package once, so that every instrumentation built on it gets
it: ours and OpenTelemetry's. A part can be deleted once the package has it.

This is the only module that uses what the package, or the OpenTelemetry SDK, keeps
private, so it is the place to look when a new version of one breaks something.
"""

import json
import logging
import sys
from collections.abc import Mapping
from functools import partial
from typing import Any

from opentelemetry.context import Context, create_key, get_value, set_value
from opentelemetry.instrumentation.utils import suppress_instrumentation
from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.semconv._incubating.attributes.openai_attributes import (
    OPENAI_API_TYPE,
    OPENAI_RESPONSE_SYSTEM_FINGERPRINT,
    OpenaiApiTypeValues,
)
from opentelemetry.trace import SpanKind, Status, StatusCode
from opentelemetry.util.genai._conversation_context import with_conversation_id
from opentelemetry.util.genai.stream import AbandonedStreamError
from opentelemetry.util.genai.utils import fq_exception_type
from wrapt import register_post_import_hook, wrap_function_wrapper

from openlit._chat import get, note_hour_cache, number, server
from openlit._integration import error_code
from openlit._semconv import GEN_AI_RESPONSE_CACHED

__all__ = [
    "HOOKS",
    "active_agent",
    "apply",
    "put_first",
    "redact_events",
    "redact_status",
    "with_conversation_id",
]

logger = logging.getLogger(__name__)

_AGENT_NAME = create_key("openlit.agent_name")
_applied = False


def active_agent(context: Context | None = None) -> str | None:
    """Return the name of the innermost agent at work, if it has one."""
    return get_value(_AGENT_NAME, context)  # type: ignore[return-value]


def _remember_agent(wrapped, instance, args, kwargs):
    """Tell the calls an agent makes which agent they are for."""
    # Also without a name, which must hide the agent around this one.
    return set_value(_AGENT_NAME, instance.agent_name, wrapped(*args, **kwargs))


def _name_agent_on_metrics(wrapped, instance, args, kwargs):
    attributes = wrapped(*args, **kwargs)
    if name := active_agent(instance.context):
        attributes.setdefault(GenAI.GEN_AI_AGENT_NAME, name)
    return attributes


def _skip_cached_tokens(wrapped, _instance, args, kwargs):
    """Tokens of a cached response were counted when the model produced them."""
    attributes = args[0] if args else kwargs["attributes"]
    if not attributes.get(GEN_AI_RESPONSE_CACHED):
        wrapped(*args, **kwargs)


def _name_agent_on_tool(wrapped, instance, args, kwargs):
    data = instance._data
    if data.agent_name is None:
        data.agent_name = active_agent(instance.context)
    return wrapped(*args, **kwargs)


_PROVIDERS = {
    "gemini": "gcp.gemini",
    "vertex_ai": "gcp.vertex_ai",
    "mistral_ai": "mistral",
}


def _internal_unless_a_service(wrapped, _instance, args, kwargs):
    """A framework's retrieval is not itself a call to a server, so not a client's."""
    invocation = wrapped(*args, **kwargs)
    if invocation._start_span and not invocation.server_address:
        invocation.span._kind = SpanKind.INTERNAL
    return invocation


def _skip_empty_chunk(wrapped, instance, args, kwargs):
    """Time only chunks with output. Set by the streams in ``_integration.py``."""
    if not getattr(instance, "openlit_empty_chunk", False):
        wrapped(*args, **kwargs)


def _note_end(wrapped, instance, args, kwargs):
    """Tell a stream the app closed early from one that came to its end."""
    if (invocation := instance._self_invocation) is not None:
        ended = isinstance(sys.exception(), (StopIteration, StopAsyncIteration))
        invocation.openlit_end = None if ended else "interrupted"
    return wrapped(*args, **kwargs)


def _note_failure(wrapped, instance, args, kwargs):
    if (invocation := instance._self_invocation) is not None:
        abandoned = isinstance(args[0], AbandonedStreamError)
        invocation.openlit_end = "interrupted" if abandoned else "error"
    return wrapped(*args, **kwargs)


def _explain_end(wrapped, instance, args, kwargs):
    """Say why a streamed answer stopped, if the provider did not get to it."""
    reason = getattr(instance, "openlit_end", None)
    # Anthropic's package says "error" for every stream that was not read to its end.
    is_unknown = instance.finish_reasons in (None, [], ["error"])
    if reason and is_unknown and not instance._finished:
        messages = instance.output_messages or []
        for message in messages:
            # OpenAI's and Anthropic's have already put "error" there.
            if message.finish_reason in (None, "", "error"):
                message.finish_reason = reason
        instance.finish_reasons = [m.finish_reason for m in messages] or [reason]
    return wrapped(*args, **kwargs)


class _Host(str):
    """A host name that also knows the port, which one package leaves out."""

    port: int | None = None


def _name_provider(wrapped, _instance, args, kwargs):
    """Use the names the conventions have now, on spans and metrics alike."""
    if isinstance(host := kwargs.get("server_address"), _Host):
        kwargs = {**kwargs, "server_address": str(host), "server_port": host.port}
    if args:
        args = (_PROVIDERS.get(args[0], args[0]), *args[1:])
    elif "provider" in kwargs:
        provider = kwargs["provider"]
        kwargs = {**kwargs, "provider": _PROVIDERS.get(provider, provider)}
    return wrapped(*args, **kwargs)


def _describe_chat(wrapped, _instance, args, kwargs):
    invocation = wrapped(*args, **kwargs)
    if (invocation.provider or "").endswith("openai"):
        invocation.attributes[OPENAI_API_TYPE] = (
            OpenaiApiTypeValues.CHAT_COMPLETIONS.value
        )
    request = args[1] if len(args) > 1 else kwargs["kwargs"]
    if isinstance(effort := request.get("reasoning_effort"), str):
        invocation.reasoning_level = effort
    return invocation


def _add_stream_fingerprint(wrapped, instance, args, kwargs):
    # Whole answers have it. Set early, for the metrics that each chunk gives.
    if fingerprint := get(args[0], "system_fingerprint"):
        invocation = instance._self_invocation
        invocation.attributes[OPENAI_RESPONSE_SYSTEM_FINGERPRINT] = fingerprint
        invocation.metric_attributes[OPENAI_RESPONSE_SYSTEM_FINGERPRINT] = fingerprint
    return wrapped(*args, **kwargs)


def _add_responses_reasoning(wrapped, _instance, args, kwargs):
    # The package reads the request into a type that leaves the reasoning out.
    params = wrapped(*args, **kwargs)
    reasoning = kwargs.get("reasoning")
    if isinstance(reasoning, Mapping):
        params.openlit_reasoning = reasoning.get("effort")
    return params


def _set_responses_reasoning(wrapped, _instance, args, kwargs):
    invocation, params = args[:2]
    if isinstance(effort := getattr(params, "openlit_reasoning", None), str):
        invocation.reasoning_level = effort
    return wrapped(*args, **kwargs)


def _add_port(wrapped, _instance, args, kwargs):
    """Record the port also when it is the usual one, as the conventions ask."""
    found = server(get(args[0], "_client", "base_url") or get(args[0], "base_url"))
    if not found:
        return wrapped(*args, **kwargs)
    return found["server_address"], found["server_port"]


def _add_google_port(wrapped, _instance, args, kwargs):
    is_vertex, address = wrapped(*args, **kwargs)
    url = (
        get(args[0], "_api_client", "_http_options", "base_url")
        or get(args[0], "_client", "server")
        or get(args[0], "sdk_configuration", "server_url")
    )
    host = _Host(address)
    host.port = server(url).get("server_port", 443)
    return is_vertex, host


_SCHEMA_TYPES = {"ARRAY", "BOOLEAN", "INTEGER", "NULL", "NUMBER", "OBJECT", "STRING"}


def _json_schema(value: Any) -> Any:
    """Spell types as JSON Schema does. Google's client has them in capitals."""
    if isinstance(value, Mapping):
        return {
            key: item.lower()
            if key == "type" and isinstance(item, str) and item in _SCHEMA_TYPES
            else _json_schema(item)
            for key, item in value.items()
        }
    return [_json_schema(item) for item in value] if isinstance(value, list) else value


def _use_json_schema(wrapped, _instance, args, kwargs):
    tools = wrapped(*args, **kwargs)
    for tool in tools:
        if parameters := getattr(tool, "parameters", None):
            tool.parameters = _json_schema(parameters)
    return tools


def _one_message(wrapped, _instance, args, kwargs):
    """A response is one answer, however many items it is made of."""
    messages = wrapped(*args, **kwargs)
    if len(messages) < 2:
        return messages
    first, *rest = messages
    first.parts = [*first.parts, *(part for m in rest for part in m.parts)]
    first.finish_reason = _overall([m.finish_reason for m in messages])
    return [first]


def _one_finish_reason(wrapped, _instance, args, kwargs):
    reasons = wrapped(*args, **kwargs)
    return [_overall(reasons)] if reasons else reasons


def _overall(reasons: list) -> Any:
    return "tool_call" if "tool_call" in reasons else reasons[-1]


def _add_anthropic_usage(wrapped, _instance, args, kwargs):
    invocation, message = args[:2]
    note_hour_cache(invocation, get(message, "usage"))
    if isinstance(tier := get(message, "usage", "service_tier"), str):
        invocation.response_service_tier = tier
    return wrapped(*args, **kwargs)


def _read_converse(wrapped, _instance, args, kwargs):
    response, invocation = args[:2]
    note_hour_cache(invocation, get(response, "usage"))
    return wrapped(*args, **kwargs)


def _read_invoke_model(wrapped, _instance, args, kwargs):
    _, body, invocation = args[:3]
    _note_claude_cache(invocation, body)
    return wrapped(*args, **kwargs)


def _read_invoke_model_chunk(wrapped, instance, args, kwargs):
    _note_claude_cache(instance._self_invocation, get(args[0], "chunk", "bytes"))
    return wrapped(*args, **kwargs)


def _note_claude_cache(invocation: Any, body: Any) -> None:
    # The package parses it too, so not again for the many without this.
    if isinstance(body, bytes) and b'"ephemeral_1h_input_tokens"' in body:
        try:
            data = json.loads(body)
        except ValueError:
            return
        usage = get(data, "usage") or get(data, "message", "usage")
        note_hour_cache(invocation, usage)


def _read_converse_chunk(wrapped, instance, args, kwargs):
    if usage := get(args[0], "metadata", "usage"):
        note_hour_cache(instance._self_invocation, usage)
    return wrapped(*args, **kwargs)


def _keep_ollama_cached(wrapped, instance, args, kwargs):
    """The package keeps only some of the last chunk's counts."""
    result = wrapped(*args, **kwargs)
    chunk, kept = args[0], instance._self_final_metadata
    if kept is not None:
        kept["prompt_eval_cached_count"] = get(chunk, "prompt_eval_cached_count")
    return result


def _add_ollama_cached(wrapped, _instance, args, kwargs):
    result = wrapped(*args, **kwargs)
    values = dict(zip(("invocation", "response"), args, strict=False)) | kwargs
    cached = number(get(values["response"], "prompt_eval_cached_count"))
    values["invocation"].cache_read_input_tokens = cached
    return result


def _text_before_tool_calls(wrapped, _instance, args, kwargs):
    """Keep the order in which a model answers: what it says, then what it calls."""
    messages = wrapped(*args, **kwargs)
    for message in messages:
        message.parts.sort(key=lambda part: part.type == "tool_call")
    return messages


def redact_events(span: Any, redactor: Any) -> None:
    """Redact a span's events, which the SDK only lets you add to."""
    for event in span._events or ():
        if changed := redactor.attributes(event.attributes or {}):
            event._attributes = {**event.attributes, **changed}


def redact_status(span: Any, redactor: Any) -> None:
    """Redact the error message of a span that failed."""
    status = span.status
    if status.description:
        status._description = redactor.text(status.description)


def put_first(provider: Any, processor: Any) -> None:
    """Add a log processor ahead of the exporters the app set up itself."""
    provider.add_log_record_processor(processor)
    processors = provider._multi_log_record_processor
    processors._log_record_processors = (
        processor,
        *(p for p in processors._log_record_processors if p is not processor),
    )


def _prefer_code(wrapped, _instance, args, kwargs):
    """Name an error as its provider does, not by the client's class."""
    error = wrapped(*args, **kwargs)
    exception = error.exception
    if exception is not None and error.type == fq_exception_type(exception):
        error.type = error_code(exception) or error.type
    return error


HOOKS = {
    "Error.from_exception": _prefer_code,
    "LocalAgentInvocation._build_span_context": _remember_agent,
    "InferenceInvocation._get_metric_attributes": _name_agent_on_metrics,
    "InferenceInvocation._record_token_metrics": _skip_cached_tokens,
    "EmbeddingInvocation._record_token_metrics": _skip_cached_tokens,
    "ToolInvocation._apply_finish": _name_agent_on_tool,
    "InferenceInvocation._on_stream_chunk": _skip_empty_chunk,
    "InferenceInvocation._finish": _explain_end,
    "RemoteAgentInvocation._finish": _explain_end,
    "_StreamTelemetry._finalize_success": _note_end,
    "_StreamTelemetry._finalize_failure": _note_failure,
    "TelemetryHandler.retrieval": _internal_unless_a_service,
    "TelemetryHandler.inference": _name_provider,
    "TelemetryHandler.embedding": _name_provider,
    "TelemetryHandler.fetch_response": _name_provider,
    "TelemetryHandler.invoke_remote_agent": _name_provider,
}


def _once(wrapped, instance, args, kwargs):
    """Some libraries turn on what is on already, which logs a warning."""
    if not instance.is_instrumented_by_opentelemetry:
        wrapped(*args, **kwargs)


def _unrecorded(wrapped, _instance, args, kwargs):
    """What a library sends its own dashboard is no part of the app's work."""
    with suppress_instrumentation():
        return wrapped(*args, **kwargs)


_OTEL = "opentelemetry.instrumentation"
_OPENAI = f"{_OTEL}.genai.openai"
_RESPONSES = f"{_OPENAI}.response_extractors"
_ANTHROPIC = f"{_OTEL}.genai.anthropic.messages_extractors"
_BEDROCK = f"{_OTEL}.genai.bedrock"
_BEDROCK_STREAM = f"{_BEDROCK}.stream"
_OLLAMA = f"{_OTEL}.genai.ollama"
_GOOGLE = f"{_OTEL}.google_genai"
# The same for the instrumentation of one library, if and when the app loads it.
LIBRARY_HOOKS = {
    (f"{_OTEL}.threading", "ThreadingInstrumentor.instrument"): _once,
    ("agents.tracing.processors", "BackendSpanExporter._export_with_deadline"): (
        _unrecorded
    ),
    (f"{_OPENAI}.utils", "get_server_address_and_port"): _add_port,
    (f"{_OPENAI}.utils", "create_chat_invocation"): _describe_chat,
    (f"{_OPENAI}.chat_wrappers", "_ChatStreamMixin._process_chunk"): (
        _add_stream_fingerprint
    ),
    (f"{_OPENAI}.utils", "_prepare_output_messages"): _text_before_tool_calls,
    (_RESPONSES, "extract_params"): _add_responses_reasoning,
    (_RESPONSES, "apply_request_attributes"): _set_responses_reasoning,
    (_RESPONSES, "get_output_messages_from_response"): _one_message,
    (_RESPONSES, "extract_finish_reasons"): _one_finish_reason,
    (_ANTHROPIC, "get_server_address_and_port"): _add_port,
    (_ANTHROPIC, "set_invocation_response_attributes"): _add_anthropic_usage,
    (f"{_BEDROCK}.extractors", "extract_converse_response"): _read_converse,
    (f"{_BEDROCK}.extractors", "extract_invoke_model_response"): _read_invoke_model,
    (_BEDROCK_STREAM, "_BedrockConverseStreamMixin._process_chunk"): (
        _read_converse_chunk
    ),
    (_BEDROCK_STREAM, "_BedrockInvokeModelStreamMixin._process_chunk"): (
        _read_invoke_model_chunk
    ),
    (f"{_OLLAMA}.utils", "apply_final_chunk"): _add_ollama_cached,
    (f"{_OLLAMA}.stream", "_ChatStreamMixin._process_chunk"): _keep_ollama_cached,
    (f"{_GOOGLE}.client_info", "get_client_info"): _add_google_port,
    (f"{_GOOGLE}.generate_content", "_to_tool_definition_common"): _use_json_schema,
}


def instruments_of(handler: Any) -> Any:
    """Return the metrics the package records."""
    return handler._instruments


def make_client(span: Any) -> None:
    """Change the kind of a span, for which there is no method."""
    span._kind = SpanKind.CLIENT


def unset_success(span: Any) -> None:
    """Leave the status alone, as only an app may call its work a success."""
    if span.status.status_code is StatusCode.OK:
        span._status = Status(StatusCode.UNSET)


def drop(span: Any, names: tuple[str, ...]) -> None:
    """Take attributes off a span, for which there is no method either.

    A name that ends with a dot stands for all that start with it.
    """
    attributes = span._attributes
    groups = tuple(name for name in names if name.endswith("."))
    for key in [k for k in attributes if k in names or k.startswith(groups)]:
        del attributes[key]


def module_of(method: str) -> str:
    """Return where to find one of the methods above."""
    parts = {
        "TelemetryHandler": "handler",
        "_StreamTelemetry": "stream",
        "Error": "types",
    }
    part = parts.get(method.partition(".")[0], "invocation")
    return f"opentelemetry.util.genai.{part}"


def apply() -> None:
    """Add everything above, once."""
    global _applied  # pylint: disable=global-statement
    if _applied:
        return
    _applied = True
    for method, wrapper in HOOKS.items():
        try:
            wrap_function_wrapper(module_of(method), method, wrapper)
        except (ImportError, AttributeError):
            logger.debug("Could not extend %s", method, exc_info=True)
    for (module, name), wrapper in LIBRARY_HOOKS.items():
        register_post_import_hook(partial(_extend, name, wrapper), module)


def _extend(name: str, wrapper: Any, module: Any) -> None:
    try:
        wrap_function_wrapper(module, name, wrapper)
    except AttributeError:
        logger.debug("Could not extend %s", name, exc_info=True)
