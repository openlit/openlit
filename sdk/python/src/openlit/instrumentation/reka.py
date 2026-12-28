"""Reka: chat."""

from typing import Any

from openlit._chat import ChatStream, get, read_response, server, start_chat
from openlit._integration import Call, Integration, Patch

_CLIENT = "reka.chat.client"


def _server(client: Any) -> dict[str, Any]:
    return server(get(client, "_client_wrapper", "_base_url"))


def _message(message: Any) -> dict[str, Any]:
    """Give a message the shape OpenAI uses."""
    return {
        "role": get(message, "role"),
        "content": get(message, "content"),
        "tool_calls": [
            {
                "index": index,
                "id": get(call, "id"),
                "function": {
                    "name": get(call, "name"),
                    "arguments": get(call, "parameters"),
                },
            }
            for index, call in enumerate(get(message, "tool_calls") or ())
        ],
    }


def _messages(messages: Any) -> Any:
    if not isinstance(messages, (list, tuple)):
        return messages
    found = []
    for message in messages:
        if get(message, "role") != "tool_output":
            found.append(_message(message))
            continue
        found.extend(
            {
                "role": "tool",
                "content": get(output, "output"),
                "tool_call_id": get(output, "tool_call_id"),
            }
            for output in get(message, "content") or ()
        )
    return found


def _response(response: Any, part: str) -> dict[str, Any]:
    usage = get(response, "usage")
    return {
        "id": get(response, "id"),
        "model": get(response, "model"),
        "choices": [
            {
                "finish_reason": get(choice, "finish_reason"),
                part: _message(get(choice, "message") or get(choice, "chunk")),
            }
            for choice in get(response, "responses") or ()
        ],
        "usage": usage
        and {
            "prompt_tokens": get(usage, "input_tokens"),
            "completion_tokens": get(usage, "output_tokens"),
        },
    }


def _start(call: Call) -> Any:
    if call.capture_content:
        params = call.params
        call.params = {**params, "messages": _messages(params.get("messages"))}
    return start_chat("rekaai", find_server=_server)(call)


def _finish(invocation: Any, response: Any, call: Call) -> None:
    read_response(invocation, _response(response, "message"), call)


class _Stream(ChatStream):
    def __init__(self, call: Call) -> None:
        super().__init__(call)
        self._said = ""

    def add(self, chunk: Any) -> None:
        response = _response(chunk, "delta")
        for choice in response["choices"]:
            content = choice["delta"]["content"]
            if not isinstance(content, str):
                continue
            # Some models repeat all the text so far in every chunk.
            if self._said and content.startswith(self._said):
                content = content[len(self._said) :]
            self._said += content
            choice["delta"]["content"] = content
        super().add(response)


class RekaInstrumentor(Integration):
    """Records Reka chat."""

    name = "reka"
    requires = ("reka-api >= 3.2.0",)
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch(_CLIENT, f"{kind}ChatClient.create", _start, _finish),
            Patch(_CLIENT, f"{kind}ChatClient.create_stream", _start, stream=_Stream),
        )
    ]
