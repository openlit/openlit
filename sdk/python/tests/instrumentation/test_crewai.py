"""CrewAI crews, flows, agents and tools, against a local model server."""

import os
from collections import Counter

import pytest

# Keep CrewAI from sending its own telemetry and traces.
os.environ["CREWAI_DISABLE_TELEMETRY"] = "true"
os.environ["CREWAI_TRACING_ENABLED"] = "false"

crewai = pytest.importorskip("crewai", minversion="1.15")
genai_openai = pytest.importorskip("opentelemetry.instrumentation.genai.openai")
threading_instrumentation = pytest.importorskip(
    "opentelemetry.instrumentation.threading"
)

from crewai.flow.flow import Flow, start
from crewai.tools import BaseTool, tool
from crewai.tools.tool_failure import ToolFailure

from openlit.instrumentation.crewai import CrewAIInstrumentor

USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


@tool("weather")
def weather(city: str) -> str:
    """Look up the weather."""
    return f"Sunny in {city}"


class Broken(BaseTool):
    """Reports a failure without raising."""

    name: str = "weather"
    description: str = "Look up the weather."

    def _run(self, city: str):
        return ToolFailure(message=f"no data for {city}")


def model(_path, body):
    """Ask for the tool once, then answer."""
    message = {"role": "assistant", "content": "It is sunny", "tool_calls": None}
    asked = any(item["role"] == "tool" for item in body["messages"])
    if body.get("tools") and not asked:
        function = {"name": "weather", "arguments": '{"city": "Paris"}'}
        call = {"id": "call_1", "type": "function", "function": function}
        message = {"role": "assistant", "content": None, "tool_calls": [call]}
    reason = "tool_calls" if message["tool_calls"] else "stop"
    base = {"id": "r1", "created": 1, "model": body["model"]}
    if body.get("stream"):
        calls = [{"index": 0, **call} for call in message["tool_calls"] or ()]
        delta = message | {"tool_calls": calls or None}
        choice = {"index": 0, "finish_reason": reason, "delta": delta}
        chunk = base | {"object": "chat.completion.chunk", "choices": [choice]}
        return [chunk, chunk | {"choices": [], "usage": USAGE}]
    return base | {
        "object": "chat.completion",
        "choices": [{"index": 0, "finish_reason": reason, "message": message}],
        "usage": USAGE,
    }


@pytest.fixture(name="instrumentor", autouse=True)
def _instrumentor(telemetry, server):
    server.reply = model
    telemetry.instrument(genai_openai.OpenAIInstrumentor)
    threads = threading_instrumentation.ThreadingInstrumentor()
    threads.instrument()
    yield telemetry.instrument(CrewAIInstrumentor)
    threads.uninstrument()


@pytest.fixture(name="agent")
def _agent(server):
    return build_agent(server, [weather])


def build_agent(server, tools):
    """Build an agent whose model is the local server."""
    llm = crewai.LLM(
        model="openai/priced-model", api_key="test", base_url=server.url, max_retries=0
    )
    return crewai.Agent(
        role="Forecaster",
        goal="Tell the weather",
        backstory="You read the sky",
        llm=llm,
        tools=tools,
        max_retry_limit=0,
    )


def build_crew(agent, **options):
    """Build a crew with one task."""
    task = crewai.Task(
        description="Weather in {city}?", expected_output="A sentence", agent=agent
    )
    return crewai.Crew(name="forecast", agents=[agent], tasks=[task], **options)


def names(spans):
    """Count spans by name."""
    return Counter(span.name for span in spans)


def tree(spans):
    """Map each span's name to its parent's name."""
    by_id = {span.context.span_id: span.name for span in spans}
    return {
        span.name: by_id.get(span.parent.span_id) if span.parent else None
        for span in spans
    }


AGENT_TREE = {
    "invoke_agent Forecaster": None,
    "chat priced-model": "invoke_agent Forecaster",
    "execute_tool weather": "invoke_agent Forecaster",
}
AGENT_COUNT = {
    "invoke_agent Forecaster": 1,
    "chat priced-model": 2,
    "execute_tool weather": 1,
}
CREW_TREE = AGENT_TREE | {
    "invoke_workflow forecast": None,
    "invoke_agent Forecaster": "invoke_workflow forecast",
}
CREW_COUNT = AGENT_COUNT | {"invoke_workflow forecast": 1}


def check(spans, expected_tree, expected_count):
    """Check the shape of a trace."""
    assert len({span.context.trace_id for span in spans}) == 1
    assert tree(spans) == expected_tree
    assert names(spans) == expected_count


def test_every_target_exists(instrumentor):
    """This version of CrewAI has every method we patch."""
    assert len(instrumentor._patched) == len(instrumentor.patches)


def test_crew(agent, telemetry):
    """A crew, its agent, its tool and each model call are recorded once."""
    build_crew(agent).kickoff(inputs={"city": "Paris"})
    spans = telemetry.spans()
    check(spans, CREW_TREE, CREW_COUNT)
    by_name = {span.name: span.attributes for span in spans}

    run = by_name["invoke_agent Forecaster"]
    assert run["gen_ai.agent.name"] == "Forecaster"
    assert run["gen_ai.agent.description"] == "Tell the weather"
    assert run["gen_ai.request.model"] == "priced-model"
    assert run["gen_ai.tool.definitions"][0]["name"] == "weather"
    assert "city" in run["gen_ai.tool.definitions"][0]["parameters"]["properties"]
    assert "Paris" in run["gen_ai.input.messages"][0]["parts"][0]["content"]
    assert run["gen_ai.output.messages"][0]["parts"][0]["content"] == "It is sunny"
    assert "gen_ai.usage.cost" not in run

    call = by_name["execute_tool weather"]
    assert call["gen_ai.tool.call.id"] == "call_1"
    assert call["gen_ai.tool.call.arguments"] == {"city": "Paris"}
    assert call["gen_ai.tool.call.result"] == {"value": "Sunny in Paris"}

    chat = by_name["chat priced-model"]
    assert chat["gen_ai.usage.input_tokens"] == 1000
    assert chat["gen_ai.usage.cost"] == pytest.approx(1.2)


@pytest.mark.parametrize("method", ["kickoff_async", "akickoff"])
async def test_async_crew(agent, telemetry, method):
    """Both async entry points give the same trace, even through threads."""
    await getattr(build_crew(agent), method)(inputs={"city": "Paris"})
    check(telemetry.spans(), CREW_TREE, CREW_COUNT)


def test_streaming_crew(agent, telemetry):
    """A streamed crew is recorded by the thread that runs it."""
    stream = build_crew(agent, stream=True).kickoff(inputs={"city": "Paris"})
    assert "".join(chunk.content for chunk in stream)
    assert stream.result.raw == "It is sunny"
    check(telemetry.spans(), CREW_TREE, CREW_COUNT)


def test_agent_alone(agent, telemetry):
    """An agent can run without a crew."""
    agent.kickoff("Weather in Paris?")
    check(telemetry.spans(), AGENT_TREE, AGENT_COUNT)


async def test_agent_alone_async(agent, telemetry):
    """``kickoff_async`` and ``kickoff`` inside a loop are each one agent."""
    await agent.kickoff_async("Weather in Paris?")
    check(telemetry.spans(), AGENT_TREE, AGENT_COUNT)


async def test_agent_in_running_loop(agent, telemetry):
    """``kickoff`` returns a coroutine inside a loop. That is one agent too."""
    await agent.kickoff("Weather in Paris?")
    check(telemetry.spans(), AGENT_TREE, AGENT_COUNT)


def test_flow(agent, telemetry):
    """A flow is a workflow around the agents its steps run."""

    class Forecast(Flow):
        """One step."""

        @start()
        async def ask(self):
            """Run the agent."""
            return (await agent.kickoff_async("Weather in Paris?")).raw

    assert Forecast().kickoff() == "It is sunny"
    workflow = "invoke_workflow Forecast"
    check(
        telemetry.spans(),
        AGENT_TREE | {workflow: None, "invoke_agent Forecaster": workflow},
        AGENT_COUNT | {workflow: 1},
    )


def test_tool_failure(server, telemetry):
    """A failure the tool reports is an error on the tool alone."""
    build_agent(server, [Broken()]).kickoff("Weather in Paris?")
    spans = {span.name: span for span in telemetry.spans()}
    assert spans["execute_tool weather"].attributes["error.type"] == "tool_reported"
    assert spans["invoke_agent Forecaster"].status.is_ok
    assert "error.type" not in spans["invoke_agent Forecaster"].attributes


def test_error(agent, server, telemetry):
    """A failed model call fails the agent and the crew, once each."""
    server.reply = lambda _path, _body: 400
    with pytest.raises(Exception, match="400"):
        build_crew(agent).kickoff(inputs={"city": "Paris"})
    spans = telemetry.spans()
    assert names(spans)["invoke_agent Forecaster"] == 1
    for span in spans:
        assert span.attributes["error.type"]


def test_tool_arguments_do_not_collide(telemetry):
    """A tool may name its arguments anything."""

    @tool("odd")
    def odd(wrapped: str, instance: str, args: str, kwargs: str) -> str:
        """Join them."""
        return wrapped + instance + args + kwargs

    assert odd.run(wrapped="a", instance="b", args="c", kwargs="d") == "abcd"
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.tool.call.arguments"]["instance"] == "b"


def test_content_is_off(server, telemetry):
    """Without content capture there are no messages, arguments or results."""
    CrewAIInstrumentor().uninstrument()
    telemetry.instrument(CrewAIInstrumentor, content_capturing_mode=None)
    build_agent(server, [weather]).kickoff("Weather in Paris?")
    ours = [span for span in telemetry.spans() if "chat" not in span.name]
    for span in ours:
        keys = " ".join(span.attributes)
        assert "messages" not in keys and "arguments" not in keys
        assert "result" not in keys and "system_instructions" not in keys
