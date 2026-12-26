"""Dynamiq: workflows, agents and the tools they call.

Its model calls go through LiteLLM or a provider's client, which record them.
"""

from typing import Any

from opentelemetry.util.genai.invocation import (
    AgentInvocation,
    ToolInvocation,
    WorkflowInvocation,
)
from opentelemetry.util.genai.types import Error, TextPart

from openlit._agents import answer, describe_tools, request, start_tool
from openlit._chat import get, text
from openlit._integration import Call, Integration, Patch


def _start_workflow(call: Call) -> WorkflowInvocation | None:
    # A workflow runs a flow, and a flow can be a step of another one.
    if call.kwargs.get("parent_run_id"):
        return None
    name = text(get(call.instance, "name"))
    # These are the defaults, not names someone chose.
    invocation = call.handler.workflow(
        None if name in ("Workflow", "Flow") else name, _attach_to_context=False
    )
    if call.capture_content:
        invocation.input_messages = request(call.params.get("input_data"))
    return invocation


def _start_agent(call: Call) -> AgentInvocation | None:
    agent = call.instance
    # Every kind of step is a node. Orchestrators are agents without a model.
    if text(get(agent, "group")) != "agents":
        return None
    asked = call.params.get("input_data")
    invocation = call.handler.invoke_local_agent(
        request_model=text(get(agent, "llm", "model")),
        agent_name=text(get(agent, "name")),
        conversation_id=text(get(asked, "session_id")),
        _attach_to_context=False,
    )
    invocation.agent_description = text(get(agent, "description"))
    if call.capture_content:
        invocation.input_messages = request(text(get(asked, "input")) or asked)
        if role := text(get(agent, "role")):
            invocation.system_instruction = [TextPart(role)]
        invocation.tool_definitions = describe_tools(get(agent, "tools"))
    return invocation


def _finish_run(invocation: Any, result: Any, call: Call) -> None:
    if call.capture_content:
        output = get(result, "output")
        content = get(output, "content")
        invocation.output_messages = answer(output if content is None else content)
    # Failures are returned, not raised.
    if error := get(result, "error"):
        kind = getattr(get(error, "type"), "__name__", None) or "_OTHER"
        invocation.fail(Error(message=str(get(error, "message")), type=kind))


def _start_tool(call: Call) -> ToolInvocation:
    # Dynamiq makes up its own id for a call, so the model's is not known here.
    tool = call.params.get("tool")
    return start_tool(
        call,
        get(tool, "name"),
        call.params.get("tool_input"),
        description=get(tool, "description"),
    )


def _finish_tool(invocation: ToolInvocation, result: Any, call: Call) -> None:
    if call.capture_content:
        invocation.tool_result = result[0]


class DynamiqInstrumentor(Integration):
    """Instruments Dynamiq."""

    name = "dynamiq"
    requires = ("dynamiq >= 0.77",)
    patches = (
        *(
            Patch(module, f"{name}.{method}", _start_workflow, _finish_run)
            for module, name in (
                ("dynamiq.workflow.workflow", "Workflow"),
                ("dynamiq.flows.flow", "Flow"),
            )
            for method in ("run_sync", "run_async")
        ),
        # ``run_async`` uses one or the other, depending on the node.
        Patch("dynamiq.nodes.node", "Node.run_sync", _start_agent, _finish_run),
        Patch(
            "dynamiq.nodes.node", "Node._run_async_native", _start_agent, _finish_run
        ),
        Patch(
            "dynamiq.nodes.agents.base", "Agent._run_tool", _start_tool, _finish_tool
        ),
    )
