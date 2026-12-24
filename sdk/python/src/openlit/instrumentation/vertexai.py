"""Vertex AI: Gemini through the older ``vertexai.generative_models`` classes.

Google replaces them with ``google-genai``, which has its own instrumentation.
"""

from collections.abc import Mapping
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
    GenAiProviderNameValues,
)
from opentelemetry.util.genai.types import (
    BlobPart,
    InputMessage,
    OutputMessage,
    ReasoningPart,
    TextPart,
    ToolCallResponsePart,
    UriPart,
)
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._chat import get, number, server, tool_call, tool_definitions
from openlit._integration import Call, Integration, Patch

_MODULE = "vertexai.generative_models._generative_models"
_FINISH_REASONS = {
    "STOP": "stop",
    "MAX_TOKENS": "length",
    "MALFORMED_FUNCTION_CALL": "error",
}


def _start(call: Call) -> Any:
    from google.cloud.aiplatform import initializer  # pylint: disable=C0415

    model, params = call.instance, call.params
    options = initializer.global_config.get_client_options(
        location_override=get(model, "_location")
    )
    invocation = call.handler.inference(
        GenAiProviderNameValues.GCP_VERTEX_AI.value,
        operation_name=GenAiOperationNameValues.GENERATE_CONTENT.value,
        request_model=model._model_name.rpartition("/")[2],
        _attach_to_context=False,
        **server(f"https://{options.api_endpoint}"),
    )
    config = params.get("generation_config") or model._generation_config
    _read_config(invocation, config if isinstance(config, Mapping) else _dict(config))
    if call.capture_content:
        _read_prompt(invocation, call)
    return invocation


def _dict(value: Any) -> Mapping[str, Any]:
    return value.to_dict() if hasattr(value, "to_dict") else {}


def _read_config(invocation: Any, config: Mapping[str, Any]) -> None:
    for name in (
        "temperature",
        "top_p",
        "top_k",
        "seed",
        "frequency_penalty",
        "presence_penalty",
    ):
        setattr(invocation, name, number(config.get(name)))
    invocation.max_tokens = number(config.get("max_output_tokens"))
    invocation.stop_sequences = config.get("stop_sequences")
    if (count := number(config.get("candidate_count"))) and count > 1:
        invocation.request_choice_count = count


def _read_prompt(invocation: Any, call: Call) -> None:
    # The library's own conversion accepts every form a prompt can take.
    from vertexai.generative_models import (  # pylint: disable=C0415
        _generative_models as library,
    )

    params, model = call.params, call.instance
    contents = library._content_types_to_gapic_contents(params["contents"])
    invocation.input_messages = [
        InputMessage(_role(content.role), _parts(content)) for content in contents
    ]
    if system := model._system_instruction:
        invocation.system_instruction = _parts(library._to_content(system))
    declared = [
        function
        for tool in params.get("tools") or model._tools or ()
        for function in _dict(tool).get("function_declarations") or ()
    ]
    invocation.tool_definitions = tool_definitions(declared)


def _role(role: str | None) -> str:
    return "assistant" if role == "model" else role or "user"


def _parts(content: Any) -> list[Any]:
    parts: list[Any] = []
    for part in content.parts:
        if part.text:
            kind = ReasoningPart if get(part, "thought") else TextPart
            parts.append(kind(part.text))
        elif call := part.function_call:
            parts.append(tool_call(call.name, _plain(call, "args")))
        elif answer := part.function_response:
            result = object_to_any_value(_plain(answer, "response"))
            parts.append(ToolCallResponsePart(result, None))
        elif blob := part.inline_data:
            kind = blob.mime_type.partition("/")[0]
            parts.append(BlobPart(blob.mime_type, kind, blob.data))
        elif file := part.file_data:
            kind = file.mime_type.partition("/")[0]
            parts.append(UriPart(file.mime_type, kind, file.file_uri))
    return parts


def _plain(message: Any, field: str) -> Any:
    """Turn a protobuf struct into plain dicts and lists."""
    return type(message).to_dict(message).get(field)


class _Answer:
    """Collects a response, which may arrive in one piece or many."""

    has_output = False

    def __init__(self, call: Call) -> None:
        self._capture = call.capture_content
        self._id = self._model = self._usage = None
        self._candidates: dict[int, tuple[list[Any], str | None]] = {}

    def add(self, chunk: Any) -> None:
        """Read one piece."""
        raw = chunk._raw_response
        self._id = raw.response_id or self._id
        self._model = raw.model_version or self._model
        self._usage = raw.usage_metadata or self._usage
        for candidate in raw.candidates:
            parts, reason = self._candidates.get(candidate.index, ([], None))
            name = candidate.finish_reason.name
            if name != "FINISH_REASON_UNSPECIFIED":
                reason = _FINISH_REASONS.get(name, "content_filter")
            for part in _parts(candidate.content):
                self.has_output = True
                if self._capture:
                    _append(parts, part)
            self._candidates[candidate.index] = (parts, reason)

    def finish(self, invocation: Any) -> None:
        """Record everything read."""
        invocation.response_id = self._id
        invocation.response_model_name = self._model
        if usage := self._usage:
            thoughts = get(usage, "thoughts_token_count") or 0
            invocation.input_tokens = usage.prompt_token_count
            invocation.output_tokens = usage.candidates_token_count + thoughts
            invocation.thinking_tokens = thoughts
            invocation.cache_read_input_tokens = usage.cached_content_token_count
        answers = [answer for _, answer in sorted(self._candidates.items())]
        invocation.finish_reasons = [reason for _, reason in answers if reason]
        if self._capture:
            invocation.output_messages = [
                OutputMessage("assistant", parts, reason) for parts, reason in answers
            ]


def _append(parts: list[Any], part: Any) -> None:
    """Add a part, joining text that was split across chunks."""
    last = parts[-1] if parts else None
    if isinstance(part, (TextPart, ReasoningPart)) and type(last) is type(part):
        parts[-1] = type(part)(last.content + part.content)
    else:
        parts.append(part)


def _finish(invocation: Any, response: Any, call: Call) -> None:
    answer = _Answer(call)
    answer.add(response)
    answer.finish(invocation)


class VertexAIInstrumentor(Integration):
    """Records every model call, including those a ``ChatSession`` makes."""

    name = "vertexai"
    requires = ("google-cloud-aiplatform >= 1.38.1",)
    # ``generate_content`` and ``send_message`` both end up in these.
    patches = [
        Patch(_MODULE, f"_GenerativeModel._generate_content{suffix}", *hooks)
        for suffix, hooks in (
            ("", (_start, _finish)),
            ("_async", (_start, _finish)),
            ("_streaming", (_start, None, _Answer)),
            ("_streaming_async", (_start, None, _Answer)),
        )
    ]
