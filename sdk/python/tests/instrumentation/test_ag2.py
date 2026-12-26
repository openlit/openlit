"""AG2 agents and tools, against a local model server."""

import json
from collections import Counter

import pytest

ag2 = pytest.importorskip("ag2", minversion="1.4")
genai_openai = pytest.importorskip("opentelemetry.instrumentation.genai.openai")

from ag2.config import OpenAICompletionsConfig
from ag2.middleware import TelemetryMiddleware

from openlit.instrumentation.ag2 import AG2Instrumentor

USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}
AGENT = "invoke_agent forecaster"
CHAT = "chat priced-model"
TOOL = "execute_tool weather"


def weather(city: str) -> str:
    """Look up the weather."""
    if city == "Atlantis":
        raise ValueError("no such city")
    return f"Sunny in {city}"


def model(_path, body):
    """Ask for the first tool once, then answer."""
    message = {"role": "assistant", "content": "It is sunny"}
    reason = "stop"
    if body.get("tools") and body["messages"][-1]["role"] != "tool":
        definition = body["tools"][0]["function"]
        name = next(iter(definition["parameters"]["properties"]))
        city = "Atlantis" if "Atlantis" in json.dumps(body["messages"]) else "Paris"
        function = {"name": definition["name"], "arguments": json.dumps({name: city})}
        call = {"id": "call_1", "type": "function", "function": function}
        message = {"role": "assistant", "content": None, "tool_calls": [call]}
        reason = "tool_calls"
    base = {"id": "r1", "created": 1, "model": body["model"]}
    if body.get("stream"):
        calls = [{"index": 0, **call} for call in message.get("tool_calls", ())]
        delta = message | ({"tool_calls": calls} if calls else {})
        choice = {"index": 0, "finish_reason": reason, "delta": delta}
        chunk = base | {"object": "chat.completion.chunk", "choices": [choice]}
        return [chunk, chunk | {"choices": [], "usage": USAGE}]
    choice = {"index": 0, "finish_reason": reason, "message": message}
    return base | {"object": "chat.completion", "choices": [choice], "usage": USAGE}


@pytest.fixture(name="instrumentor", autouse=True)
def _instrumentor(telemetry, server):
    server.reply = model
    telemetry.instrument(genai_openai.OpenAIInstrumentor)
    return telemetry.instrument(AG2Instrumentor)


def build(server, name="forecaster", tools=(weather,), streaming=False, **options):
    """Build an agent whose model is the local server."""
    config = OpenAICompletionsConfig(
        model="priced-model",
        api_key="test",
        base_url=server.url,
        max_retries=0,
        streaming=streaming,
    )
    return ag2.Agent(name, "You read the sky", config=config, tools=tools, **options)


def tree(spans):
    """List each span's name and its parent's, sorted."""
    by_id = {span.context.span_id: span.name for span in spans}
    return Counter(
        (span.name, by_id.get(span.parent.span_id) if span.parent else None)
        for span in spans
    )


ONE_RUN = {(AGENT, None): 1, (CHAT, AGENT): 2, (TOOL, AGENT): 1}


def test_every_target_exists(instrumentor):
    """This version of AG2 has every method we patch, plus the two wrapped by hand."""
    assert len(instrumentor._patched) == len(instrumentor.patches) + 2


@pytest.mark.parametrize("streaming", [False, True])
async def test_agent(server, telemetry, streaming):
    """The agent, its tool and each model call are recorded once."""
    agent = build(server, streaming=streaming)
    reply = await agent.ask("Weather in Paris?")
    assert reply.body == "It is sunny"
    spans = telemetry.spans()
    assert tree(spans) == ONE_RUN
    assert len({span.context.trace_id for span in spans}) == 1
    by_name = {span.name: span.attributes for span in spans}

    run = by_name[AGENT]
    assert run["gen_ai.agent.name"] == "forecaster"
    assert run["gen_ai.request.model"] == "priced-model"
    assert run["gen_ai.system_instructions"][0]["content"] == "You read the sky"
    assert run["gen_ai.tool.definitions"][0]["name"] == "weather"
    assert run["gen_ai.input.messages"][0]["parts"][0]["content"] == "Weather in Paris?"
    assert run["gen_ai.output.messages"][0]["parts"][0]["content"] == "It is sunny"
    assert "gen_ai.usage.cost" not in run

    call = by_name[TOOL]
    assert call["gen_ai.tool.call.id"] == "call_1"
    assert call["gen_ai.tool.description"] == "Look up the weather."
    assert call["gen_ai.tool.call.arguments"] == {"city": "Paris"}
    assert call["gen_ai.tool.call.result"] == {"value": "Sunny in Paris"}
    assert by_name[CHAT]["gen_ai.usage.cost"] == pytest.approx(1.2)
    # The conversation id reaches everything the agent does.
    assert len({span.attributes["gen_ai.conversation.id"] for span in spans}) == 1


async def test_follow_up_is_the_same_conversation(server, telemetry):
    """Each turn is one agent run, tied together by the conversation id."""
    reply = await build(server, tools=()).ask("Hello")
    await reply.ask("And tomorrow?")
    runs = [span for span in telemetry.spans() if span.name == AGENT]
    assert len(runs) == 2
    assert len({run.attributes["gen_ai.conversation.id"] for run in runs}) == 1


async def test_run(server, telemetry):
    """``run`` drives the same turn by hand."""
    async with build(server).run("Weather in Paris?") as run:
        await run.result()
    assert tree(telemetry.spans()) == ONE_RUN


async def test_agent_as_a_tool(server, telemetry):
    """A sub-agent sits under the tool call that started it."""
    writer = build(
        server, "writer", tools=[build(server).as_tool(description="Ask the sky")]
    )
    await writer.ask("Write about Paris")
    spans = telemetry.spans()
    (handoff,) = {span.name for span in spans if "execute_tool" in span.name} - {TOOL}
    assert tree(spans) == {
        ("invoke_agent writer", None): 1,
        (CHAT, "invoke_agent writer"): 2,
        (handoff, "invoke_agent writer"): 1,
        (AGENT, handoff): 1,
        (CHAT, AGENT): 2,
        (TOOL, AGENT): 1,
    }


async def test_own_telemetry_is_not_added(server, telemetry):
    """AG2's middleware neither repeats spans nor breaks the hierarchy."""
    await build(server, middleware=[TelemetryMiddleware()]).ask("Weather in Paris?")
    assert tree(telemetry.spans()) == ONE_RUN


async def test_tool_error(server, telemetry):
    """A tool's error stays on the tool: the model is told about it."""
    await build(server).ask("Weather in Atlantis?")
    spans = {span.name: span for span in telemetry.spans()}
    assert spans[TOOL].attributes["error.type"] == "ValueError"
    assert "error.type" not in spans[AGENT].attributes


async def test_model_error(server, telemetry):
    """A failed model call fails the agent, and the app sees the error."""
    server.reply = lambda _path, _body: 400
    with pytest.raises(Exception, match="400"):
        await build(server).ask("Weather in Paris?")
    spans = telemetry.spans()
    assert tree(spans) == {(AGENT, None): 1, (CHAT, AGENT): 1}
    for span in spans:
        assert span.attributes["error.type"]
