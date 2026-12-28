"""MultiOn: browsing done by its hosted agent."""

from typing import Any

from opentelemetry.util.genai.types import InputMessage, TextPart

from openlit._chat import get, number, server, text
from openlit._integration import Call, Integration, Patch
from openlit._media import set_text_output


def _start(call: Call) -> Any:
    params = call.params
    wrapper = get(call.instance, "_client_wrapper")
    invocation = call.handler.invoke_remote_agent(
        "multion",
        conversation_id=text(params.get("session_id")),
        _attach_to_context=False,
        **server(wrapper.get_base_url() if wrapper else None),
    )
    invocation.agent_id = text(params.get("agent_id"))
    invocation.temperature = number(params.get("temperature"))
    command = params.get("cmd")
    if call.capture_content and isinstance(command, str):
        invocation.input_messages = [InputMessage("user", [TextPart(command)])]
    return invocation


def _finish(invocation: Any, response: Any, call: Call) -> None:
    session_id = text(get(response, "session_id"))
    invocation.conversation_id = invocation.conversation_id or session_id
    set_text_output(invocation, get(response, "message"), call)


class _Steps:
    """Joins the text of a streamed step."""

    def __init__(self, call: Call) -> None:
        self._call = call
        self._text: list[str] = []

    def add(self, chunk: Any) -> None:
        """Read one chunk."""
        content = get(chunk, "data", "delta", "content")
        if self._call.capture_content and isinstance(content, str):
            self._text.append(content)

    def finish(self, invocation: Any) -> None:
        """Record the whole text."""
        invocation.request_stream = True
        set_text_output(invocation, "".join(self._text), self._call)


class MultiOnInstrumentor(Integration):
    """Records MultiOn agent runs."""

    name = "multion"
    requires = ("multion >= 1.0.0",)
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch("multion.base_client", f"{kind}BaseMultiOn.browse", _start, _finish),
            Patch(
                "multion.base_client", f"{kind}BaseMultiOn.retrieve", _start, _finish
            ),
            Patch(
                "multion.sessions.client", f"{kind}SessionsClient.step", _start, _finish
            ),
            Patch(
                "multion.sessions.client",
                f"{kind}SessionsClient.step_stream",
                _start,
                stream=_Steps,
            ),
        )
    ]
