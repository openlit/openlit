"""Mistral: chat, FIM, agents, conversations, responses, embeddings and audio."""

from collections.abc import Callable
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
)
from opentelemetry.util.genai.types import InputMessage, TextPart

from openlit._chat import (
    ChatStream,
    finish_embeddings,
    get,
    number,
    read_response,
    read_usage,
    server,
    start_chat,
    start_embeddings,
    start_remote_agent,
    text,
)
from openlit._integration import Call, Integration, Patch
from openlit._media import (
    set_cost,
    set_text_output,
    start_speech,
    start_transcription,
)
from openlit._pricing import pricing
from openlit._responses import ResponsesStream, finish_responses, start_responses
from openlit._semconv import GEN_AI_PROVIDER_MISTRAL as _PROVIDER

_SAMPLING = (
    "temperature",
    "top_p",
    "max_tokens",
    "random_seed",
    "stop",
    "presence_penalty",
    "frequency_penalty",
)


def _server(client: Any) -> dict[str, Any]:
    return server(client.sdk_configuration.get_server_details()[0])


def _content(content: Any) -> Any:
    """Join reasoning, which Mistral sends as a list of its own."""
    if not isinstance(content, (list, tuple)):
        return content
    return [
        {"thinking": "".join(text(get(part, "text")) or "" for part in thinking)}
        if isinstance(thinking := get(item, "thinking"), (list, tuple))
        else item
        for item in content
    ]


def _message(message: Any) -> dict[str, Any]:
    names = ("role", "tool_calls", "tool_call_id")
    return {
        **{name: get(message, name) for name in names},
        "content": _content(get(message, "content")),
    }


def _with_messages(
    start: Callable[[Call], Any],
) -> Callable[[Call], Any]:
    def start_request(call: Call) -> Any:
        messages = call.params.get("messages")
        if call.capture_content and isinstance(messages, (list, tuple)):
            messages = [_message(message) for message in messages]
            call.params = {**call.params, "messages": messages}
        return start(call)

    return start_request


def _response(response: Any, part: str) -> dict[str, Any]:
    return {
        "id": get(response, "id"),
        "model": get(response, "model"),
        "usage": get(response, "usage"),
        "choices": [
            {
                "index": get(choice, "index"),
                "finish_reason": get(choice, "finish_reason"),
                part: _message(get(choice, part)),
            }
            for choice in get(response, "choices") or ()
        ],
    }


def _finish_chat(invocation: Any, response: Any, call: Call) -> None:
    read_response(invocation, _response(response, "message"), call)


class _Stream(ChatStream):
    def add(self, chunk: Any) -> None:
        super().add(_response(get(chunk, "data"), "delta"))


_start_chat = start_chat(_PROVIDER, find_server=_server)
_start_agent = start_remote_agent(_PROVIDER, find_server=_server)
_start_completion = start_chat(
    _PROVIDER,
    find_server=_server,
    operation=GenAiOperationNameValues.TEXT_COMPLETION.value,
)


def _start_fim(call: Call) -> Any:
    invocation = _start_completion(call)
    prompt = call.params.get("prompt")
    if call.capture_content and isinstance(prompt, str):
        invocation.input_messages = [InputMessage("user", [TextPart(prompt)])]
    return invocation


def _entry(entry: Any) -> dict[str, Any]:
    """Give an entry of a conversation the shape of a chat message."""
    kind = text(get(entry, "type"))
    call_id = get(entry, "tool_call_id")
    if kind == "function.result":
        content = get(entry, "result")
        return {"role": "tool", "content": content, "tool_call_id": call_id}
    if kind == "function.call":
        function = {"name": get(entry, "name"), "arguments": get(entry, "arguments")}
        return {
            "role": "assistant",
            "tool_calls": [{"id": call_id, "function": function}],
        }
    role = text(get(entry, "role"))
    return {
        "role": role or ("assistant" if kind == "message.output" else "user"),
        "content": _content(get(entry, "content")),
    }


def _start_conversation(call: Call) -> Any:
    """Record a turn as a model call, or as an agent's if it names one."""
    params = call.params
    settings = params.get("completion_args")
    inputs = params.get("inputs")
    if call.capture_content and isinstance(inputs, (list, tuple)):
        inputs = [_entry(entry) for entry in inputs]
    call.params = {
        **params,
        **{name: get(settings, name) for name in _SAMPLING},
        "messages": inputs,
    }
    start = _start_agent if text(params.get("agent_id")) else _start_chat
    invocation = start(call)
    invocation.conversation_id = text(params.get("conversation_id"))
    instructions = text(params.get("instructions"))
    if call.capture_content and instructions:
        invocation.system_instruction = [TextPart(instructions)]
    return invocation


def _finish_conversation(invocation: Any, response: Any, call: Call) -> None:
    content: list[Any] = []
    calls: list[Any] = []
    model = None
    for entry in get(response, "outputs") or ():
        if text(get(entry, "type")) not in ("message.output", "function.call"):
            continue
        model = text(get(entry, "model")) or model
        message = _entry(entry)
        calls.extend(message.get("tool_calls") or ())
        said = message.get("content") or []
        content.extend([said] if isinstance(said, str) else said)
    choice = {
        "finish_reason": "tool_calls" if calls else "stop",
        "message": {"content": content, "tool_calls": calls},
    }
    usage = get(response, "usage")
    read_response(
        invocation, {"model": model, "choices": [choice], "usage": usage}, call
    )
    invocation.conversation_id = text(get(response, "conversation_id"))


class _ConversationStream(ChatStream):
    def __init__(self, call: Call) -> None:
        super().__init__(call)
        self._conversation: str | None = None

    def add(self, chunk: Any) -> None:
        event = get(chunk, "data")
        kind = text(get(event, "type"))
        delta: dict[str, Any] = {}
        reason = None
        if kind == "conversation.response.started":
            self._conversation = text(get(event, "conversation_id"))
        elif kind == "conversation.response.done":
            reason = "stop"
        elif kind == "message.output.delta":
            content = get(event, "content")
            delta["content"] = _content(
                content if isinstance(content, (str, list)) else [content]
            )
        elif kind == "function.call.delta":
            tool = _entry({"type": "function.call", **_fields(event)})["tool_calls"][0]
            delta["tool_calls"] = [{**tool, "index": get(event, "output_index")}]
            reason = "tool_calls"
        else:
            return
        state = self._choices.get(0)
        if reason == "stop" and state and state["finish"]:
            reason = None
        super().add(
            {
                "model": text(get(event, "model")),
                "usage": get(event, "usage"),
                "choices": [{"delta": delta, "finish_reason": reason}],
            }
        )

    def finish(self, invocation: Any) -> None:
        super().finish(invocation)
        if self._conversation:
            invocation.conversation_id = self._conversation


def _fields(event: Any) -> dict[str, Any]:
    names = ("name", "arguments", "tool_call_id")
    return {name: get(event, name) for name in names}


class _Responses(ResponsesStream):
    def add(self, chunk: Any) -> None:
        super().add(get(chunk, "data"))


def _start_embeddings(call: Call) -> Any:
    params = call.params
    call.params = {**params, "dimensions": params.get("output_dimension")}
    return start_embeddings(_PROVIDER, _server)(call)


def _finish_transcription(invocation: Any, response: Any, call: Call) -> None:
    invocation.response_model_name = text(get(response, "model"))
    usage = get(response, "usage")
    read_usage(invocation, usage)
    set_text_output(invocation, get(response, "text"), call)
    seconds = number(get(usage, "prompt_audio_seconds"))
    if seconds is not None:
        cost = pricing.audio(invocation.request_model, seconds=seconds)
        set_cost(invocation, cost)


class _TranscriptionStream:
    """Reads the last event, which holds the whole transcript."""

    has_output = False

    def __init__(self, call: Call) -> None:
        self._call = call
        self._last: Any = None

    def add(self, chunk: Any) -> None:
        """Read one event."""
        self._last = get(chunk, "data")
        # The last one repeats all the text.
        self.has_output = bool(get(self._last, "text") and not get(self._last, "usage"))

    def finish(self, invocation: Any) -> None:
        """Record the transcript."""
        if get(self._last, "usage"):
            _finish_transcription(invocation, self._last, self._call)


def _only_attached(wrapped, _instance, args, kwargs):
    """Keep the library's own spans out of the traces recorded here."""
    enabled, tracer = wrapped(*args, **kwargs)
    return enabled and kwargs.get("provider") is not None, tracer


def _both(module: str, method: str, start: Any, finish: Any, stream: Any = None):
    """Patch a method and its async twin."""
    module = f"mistralai.client.{module}"
    return [
        Patch(module, f"{method}{suffix}", start, finish, stream)
        for suffix in ("", "_async")
    ]


class MistralInstrumentor(Integration):
    """Records calls to Mistral's models and agents.

    The library can emit GenAI spans too, when asked. They always include
    prompts and have no metrics, so ours are used, and its spans are kept out of
    the app's traces. Sending them to Mistral itself still works.
    """

    name = "mistral"
    requires = ("mistralai >= 2.0.0",)
    lazy = True
    patches = [
        *_both("chat", "Chat.complete", _with_messages(_start_chat), _finish_chat),
        *_both("chat", "Chat.stream", _with_messages(_start_chat), None, _Stream),
        *_both("agents", "Agents.complete", _with_messages(_start_agent), _finish_chat),
        *_both("agents", "Agents.stream", _with_messages(_start_agent), None, _Stream),
        *_both("fim", "Fim.complete", _start_fim, _finish_chat),
        *_both("fim", "Fim.stream", _start_fim, None, _Stream),
        *(
            patch
            for action in ("start", "append", "restart")
            for patch in (
                *_both(
                    "conversations",
                    f"Conversations.{action}",
                    _start_conversation,
                    _finish_conversation,
                ),
                *_both(
                    "conversations",
                    f"Conversations.{action}_stream",
                    _start_conversation,
                    None,
                    _ConversationStream,
                ),
            )
        ),
        *_both(
            "responses",
            "Responses.create",
            start_responses(_PROVIDER, _server),
            finish_responses,
            _Responses,
        ),
        *_both("embeddings", "Embeddings.create", _start_embeddings, finish_embeddings),
        *_both(
            "transcriptions",
            "Transcriptions.complete",
            start_transcription(_PROVIDER, find_server=_server),
            _finish_transcription,
        ),
        *_both(
            "transcriptions",
            "Transcriptions.stream",
            start_transcription(_PROVIDER, find_server=_server),
            None,
            _TranscriptionStream,
        ),
        *_both(
            "speech",
            "Speech.complete",
            start_speech(_PROVIDER, find_server=_server),
            None,
        ),
    ]

    def _instrument(self, **kwargs: Any) -> None:
        super()._instrument(**kwargs)
        self.wrap(
            "mistralai.client._hooks.tracing",
            "get_or_create_otel_tracer",
            _only_attached,
        )
