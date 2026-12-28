"""DigitalOcean pydo: chat, messages, responses, agents, embeddings and media."""

from typing import Any

from opentelemetry.util.genai.types import (
    InputMessage,
    OutputMessage,
    TextPart,
    ToolCallResponsePart,
)
from opentelemetry.util.genai.utils import object_to_any_value
from wrapt import ObjectProxy

from openlit._chat import (
    ChatStream,
    content_parts,
    finish_embeddings,
    get,
    number,
    read_response,
    server,
    start_chat,
    start_embeddings,
    start_remote_agent,
    text,
    tool_call,
)
from openlit._integration import Call, Integration, Patch
from openlit._media import start_image, start_speech
from openlit._responses import ResponsesStream, finish_responses, start_responses
from openlit.instrumentation.gradient import (
    PROVIDER,
    finish_image,
)

_STOP_REASONS = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "max_tokens": "length",
    "tool_use": "tool_call",
}


def _server(resource: Any) -> dict[str, Any]:
    return server(get(resource, "_client", "inference", "_client", "_base_url"))


def _agent_server(resource: Any) -> dict[str, Any]:
    return server(get(resource, "_client", "agent_inference", "_client", "_base_url"))


# The messages API has Anthropic's shape rather than OpenAI's.


def _parts(content: Any) -> list[Any]:
    if not isinstance(content, (list, tuple)):
        return content_parts(content)
    parts: list[Any] = []
    for block in content:
        kind = text(get(block, "type"))
        if kind == "tool_use":
            parts.append(
                tool_call(get(block, "name"), get(block, "input"), get(block, "id"))
            )
        elif kind == "tool_result":
            result = object_to_any_value(get(block, "content"))
            parts.append(ToolCallResponsePart(result, get(block, "tool_use_id")))
        else:
            parts.extend(content_parts([block]))
    return parts


_start_request = start_chat(PROVIDER, find_server=_server)


def _start_messages(call: Call) -> Any:
    params = call.params
    call.params = {**params, "stop": params.get("stop_sequences")}
    invocation = _start_request(call)
    if call.capture_content:
        messages = params.get("messages")
        if isinstance(messages, (list, tuple)):
            invocation.input_messages = [
                InputMessage(
                    text(get(message, "role")) or "user",
                    _parts(get(message, "content")),
                )
                for message in messages
            ]
        invocation.system_instruction = [
            part
            for part in content_parts(params.get("system"))
            if isinstance(part, TextPart)
        ]
    return invocation


def _read_messages_usage(invocation: Any, usage: Any) -> None:
    """Record token counts, adding in the cached ones Anthropic leaves out."""
    counts = [
        number(get(usage, name))
        for name in (
            "input_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        )
    ]
    if any(count is not None for count in counts):
        invocation.input_tokens = sum(count or 0 for count in counts)
    _, invocation.cache_read_input_tokens, invocation.cache_write_input_tokens = counts
    invocation.output_tokens = number(get(usage, "output_tokens"))


def _finish_messages(invocation: Any, response: Any, call: Call) -> None:
    invocation.response_id = text(get(response, "id"))
    invocation.response_model_name = text(get(response, "model"))
    _read_messages_usage(invocation, get(response, "usage"))
    reason = text(get(response, "stop_reason"))
    reason = _STOP_REASONS.get(reason or "", reason)
    invocation.finish_reasons = [reason] if reason else []
    if call.capture_content:
        parts = _parts(get(response, "content"))
        invocation.output_messages = [OutputMessage("assistant", parts, reason)]


class _MessagesStream(ChatStream):
    """Turns message events into chat chunks."""

    def __init__(self, call: Call) -> None:
        super().__init__(call)
        self._counts: dict[str, Any] = {}

    def add(self, chunk: Any) -> None:
        message = get(chunk, "message")
        for usage in (get(message, "usage"), get(chunk, "usage")):
            self._counts.update(
                {
                    key: value
                    for key, value in (usage or {}).items()
                    if value is not None
                }
            )
        block = get(chunk, "content_block")
        delta = get(chunk, "delta")
        tool = None
        if get(block, "type") == "tool_use":
            tool = {"id": get(block, "id"), "function": {"name": get(block, "name")}}
        elif arguments := get(delta, "partial_json"):
            tool = {"function": {"arguments": arguments}}
        reason = text(get(delta, "stop_reason"))
        choice = {
            "finish_reason": _STOP_REASONS.get(reason or "", reason),
            "delta": {
                "content": get(delta, "text") or get(block, "text"),
                "reasoning": get(delta, "thinking") or get(block, "thinking"),
                "tool_calls": tool and [{**tool, "index": get(chunk, "index")}],
            },
        }
        super().add(
            {
                "id": get(message, "id"),
                "model": get(message, "model"),
                "choices": [choice],
            }
        )

    def finish(self, invocation: Any) -> None:
        super().finish(invocation)
        _read_messages_usage(invocation, self._counts)


class _Events(ObjectProxy):
    """Gives pydo's stream ``next()``, which is how the span follows it."""

    def __init__(self, stream: Any) -> None:
        super().__init__(stream)
        self._self_events = iter(stream)

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._self_events)


class _AsyncEvents(ObjectProxy):
    """The same for async streams."""

    def __init__(self, stream: Any) -> None:
        super().__init__(stream)
        self._self_events = aiter(stream)

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await anext(self._self_events)


def _events(wrapped, _instance, args, kwargs):
    return _Events(wrapped(*args, **kwargs))


async def _async_events(wrapped, _instance, args, kwargs):
    return _AsyncEvents(await wrapped(*args, **kwargs))


class PydoInstrumentor(Integration):
    """Records DigitalOcean inference and agent calls made through pydo."""

    name = "pydo"
    requires = ("pydo >= 0.10.0",)
    # The async half takes over a second to load.
    lazy = True
    patches = [
        patch
        for package in ("pydo.resources", "pydo.resources.aio")
        for patch in (
            Patch(
                f"{package}.inference.chat.completions",
                "Completions.create",
                start_chat(PROVIDER, find_server=_server),
                read_response,
                ChatStream,
            ),
            Patch(
                f"{package}.agent_inference.chat.completions",
                "Completions.create",
                start_remote_agent(PROVIDER, find_server=_agent_server),
                read_response,
                ChatStream,
            ),
            Patch(
                f"{package}.inference.messages",
                "Messages.create",
                _start_messages,
                _finish_messages,
                _MessagesStream,
            ),
            Patch(
                f"{package}.inference.responses",
                "Responses.create",
                start_responses(PROVIDER, _server),
                finish_responses,
                ResponsesStream,
            ),
            Patch(
                f"{package}.inference.embeddings",
                "Embeddings.create",
                start_embeddings(PROVIDER, _server),
                finish_embeddings,
            ),
            Patch(
                f"{package}.inference.images.generations",
                "Generations.generate",
                start_image(PROVIDER, find_server=_server),
                finish_image,
            ),
            Patch(
                f"{package}.inference.audio.speech",
                "Speech.create",
                start_speech(PROVIDER, find_server=_server),
            ),
        )
    ]

    def _instrument(self, **kwargs: Any) -> None:
        super()._instrument(**kwargs)
        extensions = "pydo.custom_extensions"
        self.wrap(extensions, "StreamingMixin._auto_streaming_call", _events)
        self.wrap(extensions, "AsyncStreamingMixin._auto_streaming_call", _async_events)
