"""Cohere: chat and embeddings, in both versions of its API, and transcription."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiProviderNameValues,
)
from opentelemetry.util.genai.types import TextPart

from openlit._chat import (
    ChatStream,
    get,
    number,
    read_response,
    server,
    start_chat,
    start_embeddings,
    text,
)
from openlit._integration import Call, Integration, Patch
from openlit._media import finish_transcription, start_transcription

_PROVIDER = GenAiProviderNameValues.COHERE.value
_CLIENT = "cohere.v2.client"
_FINISH_REASONS = {
    "COMPLETE": "stop",
    "STOP_SEQUENCE": "stop",
    "MAX_TOKENS": "length",
    "TOOL_CALL": "tool_calls",
    "ERROR": "error",
    "TIMEOUT": "error",
}


def _server(client: Any) -> dict[str, Any]:
    return server(get(client, "_raw_client", "_client_wrapper", "_base_url"))


def _finish_reason(value: Any) -> str | None:
    value = text(value)
    return _FINISH_REASONS.get(value or "", value)


def _usage(usage: Any) -> dict[str, Any] | None:
    """Give Cohere's counts the usual names. Billed units come first, as the
    conventions ask, and arrive as floats."""
    if usage is None:
        return None

    def count(name: str) -> int | None:
        value = number(get(usage, "billed_units", name))
        if value is None:
            value = number(get(usage, "tokens", name))
        return None if value is None else int(value)

    cached = number(get(usage, "cached_tokens"))
    return {
        "prompt_tokens": count("input_tokens"),
        "completion_tokens": count("output_tokens"),
        "prompt_tokens_details": {
            "cached_tokens": None if cached is None else int(cached)
        },
    }


_start_request = start_chat(_PROVIDER, find_server=_server)


def _start_chat(call: Call) -> Any:
    params = call.params
    call.params = {
        **params,
        "top_k": params.get("k"),
        "top_p": params.get("p"),
        "stop": params.get("stop_sequences"),
    }
    return _start_request(call)


def _finish_chat(invocation: Any, response: Any, call: Call) -> None:
    message = response.message
    choice = {
        "finish_reason": _finish_reason(response.finish_reason),
        "message": {
            "reasoning": get(message, "tool_plan"),
            "content": get(message, "content"),
            "tool_calls": get(message, "tool_calls"),
        },
    }
    usage = _usage(get(response, "usage"))
    read_response(
        invocation, {"id": response.id, "choices": [choice], "usage": usage}, call
    )


class _Stream(ChatStream):
    """Turns Cohere's events into chat chunks."""

    def add(self, chunk: Any) -> None:
        delta = get(chunk, "delta")
        message = get(delta, "message")
        content = get(message, "content")
        tool = get(message, "tool_calls")
        reason = get(delta, "finish_reason")
        chat = {
            "content": [content] if content else None,
            "reasoning": get(message, "tool_plan"),
            "tool_calls": [
                {
                    "index": get(chunk, "index"),
                    "id": get(tool, "id"),
                    "function": get(tool, "function"),
                }
            ]
            if tool
            else None,
        }
        choice = {"finish_reason": _finish_reason(reason), "delta": chat}
        super().add(
            {
                "id": get(chunk, "id"),
                "choices": [choice],
                "usage": _usage(get(delta, "usage")),
            }
        )


_ROLES = {"CHATBOT": "assistant", "SYSTEM": "system", "TOOL": "tool"}


def _start_chat_v1(call: Call) -> Any:
    """Start a chat of the first version, which takes the last message apart."""
    params = call.params
    history = params.get("chat_history")
    call.params = {
        **params,
        "messages": [
            *(
                {
                    "role": _ROLES.get(text(get(item, "role")) or "", "user"),
                    "content": get(item, "message"),
                }
                for item in (history if isinstance(history, list) else ())
            ),
            {"role": "user", "content": params.get("message")},
        ],
    }
    invocation = _start_chat(call)
    if call.capture_content and (preamble := text(params.get("preamble"))):
        invocation.system_instruction = [TextPart(preamble)]
    return invocation


def _answer_v1(response: Any, part: str, said: str | None) -> dict[str, Any]:
    calls = [
        {"function": {"name": get(call, "name"), "arguments": get(call, "parameters")}}
        for call in get(response, "tool_calls") or ()
    ]
    reason = _finish_reason(get(response, "finish_reason"))
    return {
        "id": get(response, "generation_id"),
        "usage": _usage(get(response, "meta")),
        "choices": [
            {"finish_reason": reason, part: {"content": said, "tool_calls": calls}}
        ],
    }


def _finish_chat_v1(invocation: Any, response: Any, call: Call) -> None:
    said = get(response, "text")
    read_response(invocation, _answer_v1(response, "message", said), call)


class _StreamV1(ChatStream):
    def add(self, chunk: Any) -> None:
        kind = get(chunk, "event_type")
        if kind == "text-generation":
            super().add({"choices": [{"delta": {"content": get(chunk, "text")}}]})
        elif kind == "stream-end":
            # It repeats the text.
            super().add(_answer_v1(get(chunk, "response"), "delta", None))


def _start_embeddings(call: Call) -> Any:
    params = call.params
    call.params = {**params, "dimensions": params.get("output_dimension")}
    invocation = start_embeddings(_PROVIDER, _server)(call)
    types = params.get("embedding_types")
    invocation.encoding_formats = list(types) if isinstance(types, list) else None
    return invocation


def _finish_embeddings(invocation: Any, response: Any, _call: Call) -> None:
    billed = get(response, "meta", "billed_units")
    counts = [number(get(billed, name)) for name in ("input_tokens", "image_tokens")]
    known = [count for count in counts if count is not None]
    invocation.input_tokens = int(sum(known)) if known else None


class CohereInstrumentor(Integration):
    """Records Cohere chat, embeddings and transcription."""

    name = "cohere"
    requires = ("cohere >= 5.14.0",)
    lazy = True
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch(_CLIENT, f"{kind}V2Client.chat", _start_chat, _finish_chat),
            Patch(_CLIENT, f"{kind}V2Client.chat_stream", _start_chat, stream=_Stream),
            Patch(
                _CLIENT,
                f"{kind}V2Client.embed",
                _start_embeddings,
                _finish_embeddings,
            ),
            Patch(
                "cohere.base_client",
                f"{kind}BaseCohere.chat",
                _start_chat_v1,
                _finish_chat_v1,
            ),
            Patch(
                "cohere.base_client",
                f"{kind}BaseCohere.chat_stream",
                _start_chat_v1,
                stream=_StreamV1,
            ),
            # It splits a large batch into several requests.
            Patch(
                "cohere.client",
                f"{kind}Client.embed",
                _start_embeddings,
                _finish_embeddings,
            ),
            Patch(
                "cohere.audio.transcriptions.client",
                f"{kind}TranscriptionsClient.create",
                start_transcription(_PROVIDER, find_server=_server),
                finish_transcription,
            ),
        )
    ]
