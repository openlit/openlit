"""Julep: chats with its agents, and the tasks they run."""

import json
from typing import Any

from opentelemetry.util.genai.types import InputMessage, OutputMessage, TextPart

from openlit._chat import (
    ChatStream,
    client_server,
    get,
    message_parts,
    read_request,
    read_response,
    text,
)
from openlit._integration import Call, Integration, Patch


def _start_chat(call: Call) -> Any:
    params = call.params
    invocation = call.handler.invoke_remote_agent(
        "julep",
        request_model=text(params.get("model")),
        request_stream=params.get("stream") is True,
        conversation_id=text(params.get("session_id")),
        _attach_to_context=False,
        **client_server(call.instance),
    )
    invocation.agent_id = text(params.get("agent"))
    read_request(invocation, call)
    return invocation


def _finish_chat(invocation: Any, response: Any, call: Call) -> None:
    read_response(invocation, response, call)
    # When Julep runs tools itself, a choice holds every message of the turn.
    messages = [
        message
        for choice in get(response, "choices") or ()
        for message in get(choice, "messages") or ()
    ]
    if call.capture_content and messages:
        invocation.output_messages = [
            OutputMessage(get(message, "role") or "assistant", message_parts(message))
            for message in messages
        ]


def _start_task(call: Call) -> Any:
    """Start a task run. Julep answers before the agent finishes it."""
    invocation = call.handler.invoke_remote_agent(
        "julep", _attach_to_context=False, **client_server(call.instance)
    )
    if call.capture_content:
        given = json.dumps(call.params.get("input"), default=str)
        invocation.input_messages = [InputMessage("user", [TextPart(given)])]
    return invocation


class JulepInstrumentor(Integration):
    """Records Julep agent runs."""

    name = "julep"
    requires = ("julep >= 2.0.0",)
    lazy = True
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch(
                "julep.resources.sessions",
                f"{kind}SessionsResource.chat",
                _start_chat,
                _finish_chat,
                ChatStream,
            ),
            Patch(
                "julep.resources.executions.executions",
                f"{kind}ExecutionsResource.create",
                _start_task,
            ),
        )
    ]
