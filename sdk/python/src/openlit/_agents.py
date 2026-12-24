"""Records agent runs and tool calls for the agent framework integrations.

A framework's model calls go through a provider's client, which has its own
instrumentation, so only workflows, agents and tools are recorded here.
"""

import json
from collections.abc import Iterable, Sequence
from contextlib import contextmanager
from typing import Any

from opentelemetry.context import Context, attach, detach, get_value, set_value
from opentelemetry.util.genai.invocation import ToolInvocation
from opentelemetry.util.genai.types import (
    FunctionToolDefinition,
    InputMessage,
    OutputMessage,
    TextPart,
)
from opentelemetry.util.genai.utils import (
    object_to_any_value,
    tool_arguments_to_any_value,
)

from openlit._chat import get, input_messages, text
from openlit._integration import Call

_ENTERED = "openlit-agents-entered"


def enter(marker: Any) -> Context | None:
    """Return the context for the run ``marker`` names, or None if inside it.

    Frameworks have several entry points that call one another, and retry by
    calling themselves. Only the outermost call gets a span.
    """
    if get_value(_ENTERED) == marker:
        return None
    return set_value(_ENTERED, marker)


class Scope:
    """Carries a value to the calls made inside a method, without a span."""

    def __init__(self, key: str, value: Any) -> None:
        self._key = key
        self._value = value

    @contextmanager
    def activate(self):
        """Make the value available inside the block."""
        token = attach(set_value(self._key, self._value))
        try:
            yield
        finally:
            detach(token)

    def stop(self) -> None:
        """There is no span to end."""

    def fail(self, error: BaseException) -> None:
        """There is no span to fail."""


def _as_text(value: Any) -> TextPart:
    if not isinstance(value, str):
        value = json.dumps(object_to_any_value(value), ensure_ascii=False)
    return TextPart(value)


def request(value: Any) -> list[InputMessage]:
    """Convert what an agent was asked: text, messages or structured input."""
    if value is None:
        return []
    is_list = isinstance(value, Sequence) and not isinstance(value, str)
    if is_list and value and all(text(get(item, "role")) for item in value):
        return input_messages(value)
    return [InputMessage("user", [_as_text(value)])]


def answer(value: Any) -> list[OutputMessage]:
    """Convert what an agent replied: text or a structured result."""
    if value is None:
        return []
    return [OutputMessage("assistant", [_as_text(value)], None)]


def describe_tools(tools: Any) -> list[FunctionToolDefinition] | None:
    """Convert tool objects that have a name, a description and a schema."""
    if not isinstance(tools, Iterable) or not (tools := list(tools)):
        return None
    definitions = []
    for tool in tools:
        if name := text(get(tool, "name")):
            schema = (
                get(tool, "args_schema")
                or get(tool, "input_schema")
                or get(tool, "parameters")
            )
            if hasattr(schema, "model_json_schema"):
                schema = schema.model_json_schema()
            definitions.append(
                FunctionToolDefinition(
                    name=name,
                    description=text(get(tool, "description")),
                    parameters=object_to_any_value(schema),
                )
            )
    return definitions or None


def start_tool(
    call: Call,
    name: Any,
    arguments: Any,
    *,
    description: Any = None,
    call_id: Any = None,
    context: Context | None = None,
) -> ToolInvocation:
    """Start a tool call. ``arguments`` may be JSON text."""
    invocation = call.handler.tool(
        text(name) or "",
        tool_type="function",
        context=context,
        _attach_to_context=False,
    )
    invocation.tool_description = text(description)
    invocation.tool_call_id = text(call_id)
    if call.capture_content:
        invocation.arguments = tool_arguments_to_any_value(arguments)
    return invocation
