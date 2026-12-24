"""Agent Framework agents over the real OpenAI client, against a local server."""

import pytest
import weather_agent
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
from opentelemetry.trace import SpanKind
from opentelemetry.util.genai.types import ContentCapturingMode
from weather_agent import by_operation, check_mcp_execution, tree, weather

from openlit.instrumentation.agent_framework import AgentFrameworkInstrumentor
from openlit.instrumentation.mcp import MCPInstrumentor

pytest.importorskip("agent_framework")
pytest.importorskip("agent_framework_openai")
# pylint: disable=wrong-import-position
from agent_framework import Agent, MCPStreamableHTTPTool, observability
from agent_framework.openai import (
    OpenAIChatCompletionClient,
    OpenAIEmbeddingClient,
)

ONE_RUN = {
    "invoke_agent helper": 1,
    "invoke_agent helper > chat priced-model": 2,
    "invoke_agent helper > execute_tool weather": 1,
}


def make_agent(server, tools=weather):
    """Build an agent that talks to the local server."""
    server.reply = weather_agent.reply
    client = OpenAIChatCompletionClient(
        model="priced-model", api_key="test", base_url=server.url
    )
    return Agent(client=client, name="helper", instructions="Be brief", tools=tools)


@pytest.fixture(name="agent")
def _agent(telemetry, server):
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(AgentFrameworkInstrumentor)
    return make_agent(server)


def test_every_patch_applies(telemetry):
    """The library still has everything we wrap."""
    assert len(telemetry.instrument(AgentFrameworkInstrumentor)._patched) == 6


async def test_run(agent, telemetry):
    """One run gives one agent, its model calls priced once, and its tool."""
    assert (await agent.run("Weather in Paris?")).text == "Sunny"
    spans = telemetry.spans()
    assert tree(spans) == ONE_RUN
    for span in by_operation(spans, "chat"):
        assert span.attributes["gen_ai.usage.input_tokens"] == 1000
        assert span.attributes["gen_ai.usage.cache_read.input_tokens"] == 400
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        assert "Paris" in span.attributes["gen_ai.input.messages"]
    (run,) = by_operation(spans, "invoke_agent")
    assert "gen_ai.usage.cost" not in run.attributes
    (tool,) = by_operation(spans, "execute_tool")
    assert "Paris" in str(tool.attributes["gen_ai.tool.call.arguments"])
    assert "gen_ai.client.inference.duration" in telemetry.metrics()
    assert tool.attributes["gen_ai.agent.name"] == "helper"
    chat = by_operation(spans, "chat")[0]
    assert chat.kind is SpanKind.CLIENT
    assert chat.attributes["server.address"] == "127.0.0.1"
    assert list(chat.attributes["gen_ai.response.finish_reasons"]) == ["tool_call"]


async def test_stream(agent, telemetry):
    """A streamed run looks the same."""
    text = "".join([u.text async for u in agent.run("Weather in Paris?", stream=True)])
    assert text == "Sunny"
    assert tree(telemetry.spans()) == ONE_RUN
    assert all(
        span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        for span in by_operation(telemetry.spans(), "chat")
    )


async def test_error(agent, telemetry, server):
    """A failed model call fails the spans around it and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(Exception, match="400"):
        await agent.run("hi")
    chat, run = telemetry.spans()
    assert (chat.name, run.name) == ("chat priced-model", "invoke_agent helper")
    assert chat.attributes["error.type"]
    assert not chat.status.is_ok
    assert not run.status.is_ok


async def test_content_off(telemetry, server):
    """No prompt, answer or tool data is recorded."""
    telemetry.instrument(
        AgentFrameworkInstrumentor,
        content_capturing_mode=ContentCapturingMode.NO_CONTENT,
    )
    await make_agent(server).run("Weather in Paris?")
    assert tree(telemetry.spans()) == ONE_RUN
    recorded = "".join(span.to_json() for span in telemetry.spans())
    assert not any(text in recorded for text in ("Paris", "Sunny", "Be brief"))


async def test_embeddings(telemetry, server):
    """An embedding call is recorded once."""
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(AgentFrameworkInstrumentor)
    server.reply = lambda path, body: {
        "object": "list",
        "model": body["model"],
        "data": [{"object": "embedding", "index": 0, "embedding": [0.1, 0.2]}],
        "usage": {"prompt_tokens": 1000, "total_tokens": 1000},
    }
    client = OpenAIEmbeddingClient(
        model="priced-model", api_key="test", base_url=server.url
    )
    await client.get_embeddings(["hi"])
    (span,) = telemetry.spans()
    assert span.name == "embeddings priced-model"
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000


@pytest.mark.parametrize("record_mcp", [True, False])
async def test_mcp_tool_is_one_execution(telemetry, server, record_mcp):
    """An MCP tool gives one execution, with the server's span beneath it."""
    telemetry.instrument(AgentFrameworkInstrumentor)
    if record_mcp:
        telemetry.instrument(MCPInstrumentor)
    with weather_agent.mcp_weather() as url:
        async with MCPStreamableHTTPTool(name="srv", url=url) as tools:
            await make_agent(server, tools).run("Weather in Paris?")
    if record_mcp:
        check_mcp_execution(telemetry.spans())
        listing = [s.name for s in telemetry.spans() if s.name == "tools/list"]
        assert len(listing) == 2  # The client's and the server's.
    (tool,) = by_operation(
        [s for s in telemetry.spans() if s.name.startswith("execute_tool")],
        "execute_tool",
    )
    assert tool.attributes["mcp.method.name"] == "tools/call"


async def test_the_users_disable_wins(telemetry, server):
    """Nothing is recorded once the user turned the framework's telemetry off."""
    observability.disable_instrumentation()
    try:
        telemetry.instrument(OpenAIInstrumentor)
        telemetry.instrument(AgentFrameworkInstrumentor)
        await make_agent(server).run("Weather in Paris?")
    finally:
        observability.enable_instrumentation(force=True)
    assert tree(telemetry.spans()[:1]) == {"chat priced-model": 1}
    assert len(telemetry.spans()) == 2
