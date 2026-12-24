"""Dynamiq workflows, agents and tools, against a local model server."""

import json
from collections import Counter

import pytest

pytest.importorskip("dynamiq")
genai_openai = pytest.importorskip("opentelemetry.instrumentation.genai.openai")

from dynamiq import Workflow
from dynamiq.connections import OpenAI as OpenAIConnection
from dynamiq.flows import Flow
from dynamiq.nodes.agents import Agent
from dynamiq.nodes.agents.exceptions import ToolExecutionException
from dynamiq.nodes.llms import OpenAI
from dynamiq.nodes.tools.function_tool import function_tool
from dynamiq.nodes.types import InferenceMode
from dynamiq.runnables import RunnableStatus

from openlit.instrumentation.dynamiq import DynamiqInstrumentor

USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}
WORKFLOW = "invoke_workflow forecast"
AGENT = "invoke_agent forecaster"
CHAT = "chat priced-model"
TOOL = "execute_tool weather"


@function_tool
def weather(city: str) -> str:
    """Look up the weather."""
    if city == "Atlantis":
        raise ToolExecutionException("no such city", recoverable=True)
    return f"Sunny in {city}"


def model(_path, body):
    """Call the ``weather`` tool once, then give the final answer."""
    tools = {tool["function"]["name"]: tool for tool in body.get("tools", ())}
    asked = any(item["role"] == "tool" for item in body["messages"])
    name = next(name for name in tools if ("weather" in name.lower()) != asked)
    city = "Atlantis" if "Atlantis" in json.dumps(body["messages"]) else "Paris"
    arguments = {"thought": "Look", "action_input": {"city": city}}
    if asked:
        arguments = {"thought": "Done", "answer": "It is sunny"}
    call = {
        "id": "call_1",
        "type": "function",
        "function": {"name": name, "arguments": json.dumps(arguments)},
    }
    message = {"role": "assistant", "content": None, "tool_calls": [call]}
    choice = {"index": 0, "finish_reason": "tool_calls", "message": message}
    return {
        "id": "r1",
        "created": 1,
        "model": body["model"],
        "object": "chat.completion",
        "choices": [choice],
        "usage": USAGE,
    }


@pytest.fixture(name="instrumentor", autouse=True)
def _instrumentor(telemetry, server):
    server.reply = model
    telemetry.instrument(genai_openai.OpenAIInstrumentor)
    return telemetry.instrument(DynamiqInstrumentor)


@pytest.fixture(name="agent")
def _agent(server):
    connection = OpenAIConnection(api_key="test", url=server.url)
    return Agent(
        name="forecaster",
        description="Tells the weather",
        role="You read the sky",
        llm=OpenAI(model="priced-model", connection=connection),
        # The decorator turned the function into a class.
        tools=[weather(name="weather")],  # pylint: disable=no-value-for-parameter
        inference_mode=InferenceMode.FUNCTION_CALLING,
        max_loops=4,
    )


def tree(spans):
    """Count pairs of a span's name and its parent's."""
    by_id = {span.context.span_id: span.name for span in spans}
    return Counter(
        (span.name, by_id.get(span.parent.span_id) if span.parent else None)
        for span in spans
    )


AGENT_RUN = {(AGENT, None): 1, (CHAT, AGENT): 2, (TOOL, AGENT): 1}
WORKFLOW_RUN = {
    (WORKFLOW, None): 1,
    (AGENT, WORKFLOW): 1,
    (CHAT, AGENT): 2,
    (TOOL, AGENT): 1,
}


def test_every_target_exists(instrumentor):
    """This version of Dynamiq has every method we patch."""
    assert len(instrumentor._patched) == len(instrumentor.patches)


def test_agent(agent, telemetry):
    """The agent, its tool and each model call are recorded once."""
    result = agent.run({"input": "Weather in Paris?", "session_id": "s1"})
    assert result.output["content"] == "It is sunny"
    spans = telemetry.spans()
    assert tree(spans) == AGENT_RUN
    assert {span.attributes["gen_ai.conversation.id"] for span in spans} == {"s1"}
    by_name = {span.name: span.attributes for span in spans}

    run = by_name[AGENT]
    assert run["gen_ai.agent.description"] == "Tells the weather"
    assert "priced-model" in run["gen_ai.request.model"]
    assert run["gen_ai.tool.definitions"][0]["name"] == "weather"
    assert "city" in run["gen_ai.tool.definitions"][0]["parameters"]["properties"]
    assert run["gen_ai.input.messages"][0]["parts"][0]["content"] == "Weather in Paris?"
    assert run["gen_ai.output.messages"][0]["parts"][0]["content"] == "It is sunny"
    assert "gen_ai.usage.cost" not in run

    call = by_name[TOOL]
    assert call["gen_ai.tool.call.arguments"] == {"city": "Paris"}
    assert call["gen_ai.tool.call.result"] == {"value": "Sunny in Paris"}
    assert by_name[CHAT]["gen_ai.usage.cost"] == pytest.approx(1.2)


async def test_agent_async(agent, telemetry):
    """Inside a loop, the agent runs in a thread and stays in one trace."""
    await agent.run({"input": "Weather in Paris?"})
    assert tree(telemetry.spans()) == AGENT_RUN


def test_workflow(agent, telemetry):
    """A workflow is one span, though it runs a flow."""
    workflow = Workflow(name="forecast", flow=Flow(nodes=[agent]))
    result = workflow.run({"input": "Weather in Paris?"})
    assert result.status is RunnableStatus.SUCCESS
    spans = telemetry.spans()
    assert tree(spans) == WORKFLOW_RUN
    assert len({span.context.trace_id for span in spans}) == 1


async def test_workflow_async(agent, telemetry):
    """The async run gives the same trace."""
    workflow = Workflow(name="forecast", flow=Flow(nodes=[agent]))
    await workflow.run({"input": "Weather in Paris?"})
    assert tree(telemetry.spans()) == WORKFLOW_RUN


def test_flow_alone(agent, telemetry):
    """A flow can run without a workflow around it."""
    Flow(name="forecast", nodes=[agent]).run({"input": "Weather in Paris?"})
    assert tree(telemetry.spans()) == WORKFLOW_RUN


def test_tool_error(agent, telemetry):
    """A tool's error stays on the tool: the model is told about it."""
    agent.run({"input": "Weather in Atlantis?"})
    spans = {span.name: span.attributes for span in telemetry.spans()}
    assert spans[TOOL]["error.type"].endswith("ToolExecutionException")
    assert "error.type" not in spans[AGENT]


def test_error(agent, server, telemetry):
    """Failures are returned, and still end up on the spans."""
    server.reply = lambda _path, _body: 400
    workflow = Workflow(name="forecast", flow=Flow(nodes=[agent]))
    result = workflow.run({"input": "Weather in Paris?"})
    assert result.status is RunnableStatus.FAILURE
    for span in telemetry.spans():
        assert span.attributes["error.type"]
