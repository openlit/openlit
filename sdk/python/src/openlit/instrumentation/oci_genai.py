"""Oracle Cloud (OCI) Generative AI: chat and embeddings."""

import json
from collections.abc import Mapping
from typing import Any

from openlit._chat import (
    ChatStream,
    finish_embeddings,
    get,
    number,
    read_request,
    read_response,
    server,
    text,
)
from openlit._integration import Call, Integration, Patch, SyncStream

_PROVIDER = "oracle_cloud.generative_ai"
_CLIENT = "oci.generative_ai_inference.generative_ai_inference_client"
_SETTINGS = (
    "temperature",
    "top_p",
    "top_k",
    "frequency_penalty",
    "presence_penalty",
    "seed",
    "max_tokens",
    "max_completion_tokens",
    "tools",
)
_FINISH_REASONS = {
    "complete": "stop",
    "stop_sequence": "stop",
    "max_tokens": "length",
    "tool_call": "tool_calls",
}


def _target(call: Call, details: Any) -> dict[str, Any]:
    mode = get(details, "serving_mode")
    model = text(get(mode, "model_id")) or text(get(mode, "endpoint_id"))
    address = server(get(call.instance, "base_client", "endpoint"))
    return {"request_model": model, "_attach_to_context": False, **address}


def _message(message: Any) -> dict[str, Any]:
    """Convert a message of any of OCI's three chat formats."""
    role = (text(get(message, "role")) or "assistant").lower()
    content = get(message, "content")
    if content is None:
        content = get(message, "message")
    if role == "tool" and isinstance(content, list):
        content = "".join(get(part, "text") or "" for part in content)
    return {
        "role": "assistant" if role == "chatbot" else role,
        "content": content,
        "reasoning_content": get(message, "reasoning_content"),
        "tool_call_id": get(message, "tool_call_id"),
        "tool_calls": [_tool_call(call) for call in get(message, "tool_calls") or ()],
    }


def _tool_call(call: Any) -> dict[str, Any]:
    function = get(call, "function") or call
    arguments = get(function, "arguments") or get(function, "parameters")
    return {
        "id": get(call, "id"),
        "function": {"name": get(function, "name"), "arguments": arguments},
    }


def _choices(response: Any) -> list[dict[str, Any]]:
    """Find the answers in a response, or in one event of a stream."""
    choices = get(response, "choices")
    if choices is None:
        message = get(response, "message")
        if message is None:
            message = {
                "content": get(response, "text"),
                "tool_calls": get(response, "tool_calls"),
            }
        choices = [
            {
                "index": get(response, "index"),
                "message": message,
                "finish_reason": get(response, "finish_reason"),
            }
        ]
    return [
        {
            "index": get(choice, "index"),
            "message": _message(get(choice, "message")),
            "finish_reason": _finish_reason(get(choice, "finish_reason")),
        }
        for choice in choices
    ]


def _finish_reason(value: Any) -> str | None:
    value = (text(value) or "").lower()
    return _FINISH_REASONS.get(value, value) or None


class _OpenStream:
    """Keeps a call open until the events in its response have been read."""

    def __init__(self, invocation: Any) -> None:
        self.invocation = invocation
        self.activate = invocation.activate
        self.fail = invocation.fail

    def stop(self) -> None:
        """The stream ends the call."""


class _Events(ChatStream):
    def add(self, chunk: Any) -> None:
        event = _snake_case(json.loads(chunk.data))
        choices = _choices(event)
        for choice in choices:
            choice["delta"] = choice.pop("message")
            # Cohere's last event repeats the whole text.
            if choice["finish_reason"] and get(event, "api_format") == "COHERE":
                choice["delta"]["content"] = None
        super().add({**event, "choices": choices})


def _snake_case(value: Any) -> Any:
    """Name the fields of an event the way OCI's own models do."""
    if isinstance(value, list):
        return [_snake_case(item) for item in value]
    if not isinstance(value, Mapping):
        return value
    return {
        "".join(f"_{c.lower()}" if c.isupper() else c for c in key): (
            # A tool's arguments keep the names the app gave them.
            item if key in ("arguments", "parameters") else _snake_case(item)
        )
        for key, item in value.items()
    }


def _start_chat(call: Call) -> Any:
    details = call.params.get("chat_details")
    request = get(details, "chat_request")
    invocation = call.handler.inference(_PROVIDER, **_target(call, details))
    call.params = {
        **{name: get(request, name) for name in _SETTINGS},
        "stop": get(request, "stop") or get(request, "stop_sequences"),
        "n": get(request, "num_generations"),
        "reasoning_effort": (text(get(request, "reasoning_effort")) or "").lower(),
        "response_format": {
            "type": (text(get(request, "response_format", "type")) or "").lower()
        },
        "messages": _history(request) if call.capture_content else None,
    }
    read_request(invocation, call)
    return _OpenStream(invocation) if get(request, "is_stream") else invocation


def _history(request: Any) -> list[dict[str, Any]]:
    messages = get(request, "messages")
    if messages is None:
        # Cohere's first format sends the new message apart from the old ones.
        messages = [
            {"role": "system", "content": get(request, "preamble_override")},
            *(get(request, "chat_history") or ()),
            {"role": "user", "content": get(request, "message")},
        ]
    return [
        message
        for message in map(_message, messages)
        if message["content"] or message["tool_calls"]
    ]


def _finish_chat(invocation: Any, response: Any, call: Call) -> None:
    result = get(response, "data")
    if isinstance(invocation, _OpenStream):
        invocation = invocation.invocation
        if events := get(result, "events"):
            result.events = lambda: SyncStream(events(), invocation, _Events(call))
            return
    answer = get(result, "chat_response")
    read_response(
        invocation,
        {
            "id": get(answer, "id"),
            "model": get(result, "model_id"),
            "usage": get(answer, "usage"),
            "choices": _choices(answer),
        },
        call,
    )
    invocation.stop()


def _start_embed(call: Call) -> Any:
    details = call.params.get("embed_text_details")
    invocation = call.handler.embedding(_PROVIDER, **_target(call, details))
    invocation.dimension_count = number(get(details, "output_dimensions"))
    invocation.encoding_formats = get(details, "embedding_types")
    return invocation


def _finish_embed(invocation: Any, response: Any, call: Call) -> None:
    result = get(response, "data")
    found = {"model": get(result, "model_id"), "usage": get(result, "usage")}
    finish_embeddings(invocation, found, call)


class OCIGenAIInstrumentor(Integration):
    """Records OCI Generative AI chat and embeddings."""

    name = "oci_genai"
    requires = ("oci >= 2.100.0",)
    patches = [
        Patch(_CLIENT, "GenerativeAiInferenceClient.chat", _start_chat, _finish_chat),
        Patch(
            _CLIENT,
            "GenerativeAiInferenceClient.embed_text",
            _start_embed,
            _finish_embed,
        ),
    ]
