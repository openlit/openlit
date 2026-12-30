"""AG2: agents and tools.

AG2 has a telemetry middleware of its own, which people add agent by agent. Its
messages and some attribute names are not the conventions', so agents are
recorded here, and that middleware is kept to tracer providers passed to it.
"""

from contextlib import asynccontextmanager
from typing import Any

from opentelemetry.trace import NoOpTracer
from opentelemetry.util.genai.invocation import AgentInvocation, ToolInvocation
from opentelemetry.util.genai.types import TextPart
from wrapt import FunctionWrapper

from openlit._agents import answer, describe_tools, request, start_tool
from openlit._chat import get, text
from openlit._integration import Call, Integration, Patch, _wrapper


def _contents(parts: Any) -> Any:
    """Return what the parts carry: one value, or a list of several."""
    values = [
        value
        for part in parts or ()
        if (value := get(part, "content") or get(part, "data")) is not None
    ]
    return values[0] if len(values) == 1 else values or None


def _start_agent(turn: Call) -> AgentInvocation:
    agent, context = turn.instance, turn.params.get("context")
    stream_id = get(context, "stream", "id")
    invocation = turn.handler.invoke_local_agent(
        request_model=text(get(turn.params.get("client"), "model"))
        or text(get(agent, "config", "model")),
        agent_name=text(get(agent, "name")),
        conversation_id=str(stream_id) if stream_id else None,
        _attach_to_context=False,
    )
    if turn.capture_content:
        event = turn.params.get("event")
        invocation.input_messages = request(_contents(get(event, "parts")))
        invocation.system_instruction = [
            TextPart(prompt)
            for prompt in get(context, "prompt") or ()
            if isinstance(prompt, str)
        ]
        tools = (*agent.tools, *(turn.params.get("additional_tools") or ()))
        invocation.tool_definitions = describe_tools(
            get(tool, "schema", "function") for tool in tools
        )
    return invocation


def _finish_agent(invocation: AgentInvocation, reply: Any, call: Call) -> None:
    if call.capture_content:
        invocation.output_messages = answer(get(reply, "body"))


def _wrap_turn(integration: Integration):
    """Record a turn, which AG2 runs by calling what this scope yields."""

    @asynccontextmanager
    async def record(scope, turn):
        patch = Patch(
            "ag2.agent",
            "Agent._drive_scope",
            lambda _call: _start_agent(turn),
            _finish_agent,
        )
        async with scope as drive:
            yield FunctionWrapper(drive, _wrapper(integration, patch))

    def wrapper(wrapped, instance, args, kwargs):
        scope = wrapped(*args, **kwargs)
        return record(scope, Call(integration, wrapped, instance, args, kwargs))

    return wrapper


def _start_tool(call: Call) -> ToolInvocation:
    event = call.params.get("event")
    return start_tool(
        call,
        get(call.instance, "name") or get(event, "name"),
        get(event, "arguments"),
        description=get(call.instance, "schema", "function", "description"),
        call_id=get(event, "id"),
    )


def _finish_tool(invocation: ToolInvocation, event: Any, call: Call) -> None:
    if call.capture_content:
        invocation.tool_result = _contents(get(event, "result", "parts"))
    # AG2 hands a tool's error back to the model instead of raising it.
    error = get(event, "error")
    if isinstance(error, BaseException):
        invocation.fail(error)


def _own_tracer(wrapped, _instance, args, kwargs):
    return wrapped(*args, **kwargs) if any((*args, *kwargs.values())) else NoOpTracer()


class AG2Instrumentor(Integration):
    """Instruments AG2."""

    name = "ag2"
    requires = ("ag2 >= 1.4",)
    patches = (
        Patch(
            "ag2.tools.final.function_tool",
            "FunctionTool.__call__",
            _start_tool,
            _finish_tool,
        ),
        Patch(
            "ag2.tools.toolkits.mcp_server.toolkit",
            "_MCPProxyTool.__call__",
            _start_tool,
            _finish_tool,
        ),
        Patch(
            "ag2.tools.builtin.anthropic_bash",
            "AnthropicBashTool.__call__",
            _start_tool,
            _finish_tool,
        ),
    )

    def _instrument(self, **kwargs: Any) -> None:
        super()._instrument(**kwargs)
        self.wrap("ag2.agent", "Agent._drive_scope", _wrap_turn(self))
        self.wrap("ag2.middleware.builtin.telemetry", "_get_tracer", _own_tracer)
