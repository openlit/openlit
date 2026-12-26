"""AI21: chat and conversational RAG."""

from typing import Any

from openlit._chat import ChatStream, get, read_response, server, start_chat
from openlit._integration import Call, Integration, Patch

_RESOURCES = "ai21.clients.studio.resources"
_RAG = f"{_RESOURCES}.studio_conversational_rag"


def _server(resource: Any) -> dict[str, Any]:
    return server(get(resource, "_client", "_base_url"))


_start = start_chat("ai21", find_server=_server)


def _finish_rag(invocation: Any, response: Any, call: Call) -> None:
    # Its choices are plain messages.
    choices = [{"message": message} for message in response.choices]
    read_response(invocation, {"id": response.id, "choices": choices}, call)


class AI21Instrumentor(Integration):
    """Records AI21 chat completions and conversational RAG."""

    name = "ai21"
    requires = ("ai21 >= 3.0.0",)
    patches = [
        Patch(
            f"{_RESOURCES}.chat.chat_completions",
            "ChatCompletions.create",
            _start,
            read_response,
            ChatStream,
        ),
        Patch(
            f"{_RESOURCES}.chat.async_chat_completions",
            "AsyncChatCompletions.create",
            _start,
            read_response,
            ChatStream,
        ),
        Patch(_RAG, "StudioConversationalRag.create", _start, _finish_rag),
        Patch(_RAG, "AsyncStudioConversationalRag.create", _start, _finish_rag),
    ]
