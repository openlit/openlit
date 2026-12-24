"""Reads the Responses API shape, for the providers that share it with OpenAI."""

from collections.abc import Callable, Sequence
from typing import Any

from opentelemetry.util.genai.types import (
    InputMessage,
    OutputMessage,
    ReasoningPart,
    TextPart,
    ToolCallResponsePart,
)
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._chat import (
    ChatStream,
    client_server,
    content_parts,
    get,
    number,
    start_chat,
    text,
    tool_call,
)
from openlit._integration import Call


def _item_parts(item: Any) -> list[Any]:
    """Convert one input or output item."""
    kind = text(get(item, "type"))
    if kind == "function_call":
        name, arguments = get(item, "name"), get(item, "arguments")
        return [tool_call(name, arguments, get(item, "call_id") or get(item, "id"))]
    if kind == "function_call_output":
        output = object_to_any_value(get(item, "output"))
        return [ToolCallResponsePart(output, get(item, "call_id"))]
    if kind == "reasoning":
        parts = get(item, "content") or get(item, "summary")
        return [ReasoningPart(part.content) for part in content_parts(parts)]
    return content_parts(get(item, "content") or [item])


def _role(item: Any) -> str:
    kind = text(get(item, "type"))
    if kind == "function_call_output":
        return "tool"
    if kind in ("function_call", "reasoning"):
        return "assistant"
    return text(get(item, "role")) or "user"


def start_responses(
    provider: str, find_server: Callable[[Any], dict[str, Any]] = client_server
) -> Callable[[Call], Any]:
    """Build the ``start`` of a Responses patch."""
    start_request = start_chat(provider, find_server=find_server)

    def start(call: Call) -> Any:
        invocation = start_request(call)
        params = call.params
        if (limit := number(params.get("max_output_tokens"))) is not None:
            invocation.max_tokens = limit
        invocation.previous_response_id = text(params.get("previous_response_id"))
        if call.capture_content:
            items = params.get("input")
            if isinstance(items, str):
                invocation.input_messages = [InputMessage("user", [TextPart(items)])]
            elif isinstance(items, Sequence):
                invocation.input_messages = [
                    InputMessage(_role(item), _item_parts(item)) for item in items
                ]
            if instructions := text(params.get("instructions")):
                invocation.system_instruction = [TextPart(instructions)]
        return invocation

    return start


def read_responses_usage(invocation: Any, usage: Any) -> None:
    """Record token counts. Input tokens include the cached ones."""
    invocation.input_tokens = number(get(usage, "input_tokens"))
    invocation.output_tokens = number(get(usage, "output_tokens"))
    invocation.cache_read_input_tokens = number(
        get(usage, "input_tokens_details", "cached_tokens")
    )
    invocation.thinking_tokens = number(
        get(usage, "output_tokens_details", "reasoning_tokens")
    )


def _finish_reason(response: Any, items: Sequence[Any]) -> str | None:
    status = text(get(response, "status"))
    if status == "incomplete":
        reason = text(get(response, "incomplete_details", "reason"))
        return "length" if reason == "max_output_tokens" else reason
    if status == "failed":
        return "error"
    if status == "cancelled":
        return "interrupted"
    if any(get(item, "type") == "function_call" for item in items):
        return "tool_call"
    return "stop" if status == "completed" else None


def finish_responses(invocation: Any, response: Any, call: Call) -> None:
    """Record a complete response."""
    invocation.response_id = text(get(response, "id"))
    invocation.response_model_name = text(get(response, "model"))
    invocation.response_service_tier = text(get(response, "service_tier"))
    read_responses_usage(invocation, get(response, "usage"))
    items = get(response, "output") or ()
    reason = _finish_reason(response, items)
    invocation.finish_reasons = [reason] if reason else []
    if call.capture_content and items:
        parts = [part for item in items for part in _item_parts(item)]
        invocation.output_messages = [OutputMessage("assistant", parts, reason)]


class ResponsesStream(ChatStream):
    """Reads a streamed response.

    OpenAI's events carry the whole response so far, so the last one is enough.
    Some providers send chat chunks instead, which are put back together.
    """

    def __init__(self, call: Call) -> None:
        super().__init__(call)
        self._call = call
        self._response: Any = None

    def add(self, chunk: Any) -> None:
        """Read one event."""
        response = get(chunk, "response")
        if response is not None:
            self._response = response
            return
        super().add(chunk)
        # Their own events: a piece of text or arguments, or the start of a tool call.
        if get(chunk, "delta") or get(chunk, "item", "name"):
            self.has_output = text(get(chunk, "type")) != "response.output_item.done"

    def finish(self, invocation: Any) -> None:
        """Record the whole response."""
        if self._response is None:
            super().finish(invocation)
        else:
            finish_responses(invocation, self._response, self._call)
