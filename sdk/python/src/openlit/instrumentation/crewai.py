"""CrewAI: crews and flows, agents and tools."""

from typing import Any

from opentelemetry.context import get_value
from opentelemetry.util.genai.invocation import (
    AgentInvocation,
    ToolInvocation,
    WorkflowInvocation,
)
from opentelemetry.util.genai.types import Error, TextPart

from openlit._agents import (
    Scope,
    answer,
    describe_tools,
    enter,
    request,
    start_tool,
)
from openlit._chat import get, text
from openlit._integration import Call, Integration, Patch

_CALL_ID = "openlit-crewai-tool-call-id"
# CrewAI builds its agent loop and its memory out of flows of its own.
_INTERNAL = ("crewai.agents.", "crewai.memory.", "crewai.experimental.")


def _start_workflow(call: Call, name: str | None) -> WorkflowInvocation | None:
    # These two hand over to another call of the same method, recorded instead.
    restored = get(call.params, "from_checkpoint", "restore_from")
    if get(call.instance, "stream") or restored:
        return None
    if (context := enter(id(call.instance))) is None:
        return None
    invocation = call.handler.workflow(name, context=context, _attach_to_context=False)
    if call.capture_content:
        invocation.input_messages = request(call.params.get("inputs") or None)
    return invocation


def _start_crew(call: Call) -> WorkflowInvocation | None:
    name = text(get(call.instance, "name"))
    # "crew" is the default, not a name someone chose.
    return _start_workflow(call, name if name != "crew" else None)


def _start_flow(call: Call) -> WorkflowInvocation | None:
    kind = type(call.instance)
    if f"{kind.__module__}.".startswith(_INTERNAL):
        return None
    return _start_workflow(call, text(get(call.instance, "name")) or kind.__name__)


def _finish_workflow(invocation: WorkflowInvocation, result: Any, call: Call) -> None:
    if call.capture_content:
        raw = get(result, "raw")
        invocation.output_messages = answer(result if raw is None else raw)


def _start_agent(call: Call) -> AgentInvocation | None:
    agent, params = call.instance, call.params
    task = params.get("task")
    messages = params.get("messages")
    if get(params, "from_checkpoint", "restore_from"):
        return None
    # A failed run is retried by calling the same method again.
    context = enter((id(agent), id(messages if task is None else task)))
    if context is None:
        return None
    invocation = call.handler.invoke_local_agent(
        request_model=text(get(agent, "llm", "model")),
        agent_name=text(get(agent, "role")),
        context=context,
        _attach_to_context=False,
    )
    invocation.agent_description = text(get(agent, "goal"))
    if call.capture_content:
        if backstory := text(get(agent, "backstory")):
            invocation.system_instruction = [TextPart(backstory)]
        asked = messages if task is None else get(task, "description")
        invocation.input_messages = request(asked)
        invocation.tool_definitions = describe_tools(
            params.get("tools") or get(agent, "tools")
        )
    return invocation


def _finish_agent(invocation: AgentInvocation, result: Any, call: Call) -> None:
    if call.capture_content:
        raw = get(result, "raw")
        invocation.output_messages = answer(result if raw is None else raw)


def _start_tool(call: Call) -> ToolInvocation:
    tool = call.instance
    arguments = call.kwargs or dict(enumerate(call.args))
    # A structured tool takes its arguments as one value.
    if type(tool).__name__ == "CrewStructuredTool":
        arguments = call.params.get("input")
    return start_tool(
        call,
        get(tool, "name"),
        arguments,
        description=get(tool, "description"),
        call_id=get_value(_CALL_ID),
    )


def _finish_tool(invocation: ToolInvocation, result: Any, call: Call) -> None:
    if call.capture_content:
        invocation.tool_result = result
    # A tool can report a failure without raising.
    if type(result).__name__ == "ToolFailure":
        reason = text(get(result, "reason")) or "tool_reported"
        invocation.fail(Error(message=str(get(result, "message")), type=reason))


def _tool_call_id(call: Call) -> Scope | None:
    call_id = text(get(call.params.get("tool_call"), "id"))
    return Scope(_CALL_ID, call_id) if call_id else None


class CrewAIInstrumentor(Integration):
    """Instruments CrewAI."""

    name = "crewai"
    requires = ("crewai >= 1.15",)
    patches = (
        Patch("crewai.crew", "Crew.kickoff", _start_crew, _finish_workflow),
        Patch("crewai.crew", "Crew.akickoff", _start_crew, _finish_workflow),
        Patch(
            "crewai.flow.runtime", "Flow.kickoff_async", _start_flow, _finish_workflow
        ),
        Patch(
            "crewai.flow.runtime", "Flow.resume_async", _start_flow, _finish_workflow
        ),
        Patch("crewai.agent.core", "Agent.execute_task", _start_agent, _finish_agent),
        Patch("crewai.agent.core", "Agent.aexecute_task", _start_agent, _finish_agent),
        Patch("crewai.agent.core", "Agent.kickoff", _start_agent, _finish_agent),
        Patch("crewai.agent.core", "Agent.kickoff_async", _start_agent, _finish_agent),
        Patch("crewai.lite_agent", "LiteAgent.kickoff", _start_agent, _finish_agent),
        Patch("crewai.tools.base_tool", "BaseTool.run", _start_tool, _finish_tool),
        Patch("crewai.tools.base_tool", "BaseTool.arun", _start_tool, _finish_tool),
        Patch("crewai.tools.base_tool", "Tool.run", _start_tool, _finish_tool),
        Patch("crewai.tools.base_tool", "Tool.arun", _start_tool, _finish_tool),
        Patch(
            "crewai.tools.structured_tool",
            "CrewStructuredTool.invoke",
            _start_tool,
            _finish_tool,
        ),
        Patch(
            "crewai.tools.structured_tool",
            "CrewStructuredTool.ainvoke",
            _start_tool,
            _finish_tool,
        ),
        Patch(
            "crewai.agents.agent_executor",
            "AgentExecutor._execute_single_native_tool_call",
            _tool_call_id,
        ),
        Patch(
            "crewai.agents.step_executor",
            "execute_single_native_tool_call",
            _tool_call_id,
        ),
    )
