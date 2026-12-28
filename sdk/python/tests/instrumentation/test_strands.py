"""Strands agents over the real OpenAI client, against a local server."""

import pytest
import weather_agent
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
from opentelemetry.util.genai.types import ContentCapturingMode
from weather_agent import by_operation, check_mcp_execution, tree

from openlit.instrumentation.mcp import MCPInstrumentor
from openlit.instrumentation.strands import StrandsInstrumentor

pytest.importorskip("strands")
# pylint: disable=wrong-import-position
from mcp.client.streamable_http import streamable_http_client
from strands import Agent, tool
from strands.models.model import Model
from strands.models.openai import OpenAIModel
from strands.multiagent import GraphBuilder
from strands.telemetry.tracer import get_tracer
from strands.tools.mcp import MCPClient

ONE_RUN = {
    "invoke_agent helper": 1,
    "invoke_agent helper > chat priced-model": 2,
    "invoke_agent helper > execute_tool weather": 1,
}


@tool
def weather(city: str) -> str:
    """Tell the weather."""
    return f"Sunny in {city}"


@tool(name="weather")
def broken(city: str) -> str:
    """Tell the weather."""
    raise RuntimeError(f"no {city}")


def make_agent(server, tools=(weather,), name="helper"):
    """Build an agent that talks to the local server."""
    server.reply = weather_agent.reply
    client_args = {"api_key": "test", "base_url": server.url, "max_retries": 0}
    return Agent(
        model=OpenAIModel(client_args=client_args, model_id="priced-model"),
        name=name,
        system_prompt="Be brief",
        tools=list(tools),
        callback_handler=None,
    )


@pytest.fixture(name="agent")
def _agent(telemetry, server):
    telemetry.instrument(OpenAIInstrumentor)
    agent = make_agent(server)  # Agents made before instrumenting count too.
    telemetry.instrument(StrandsInstrumentor)
    return agent


def test_every_patch_applies(telemetry):
    """The library still has every method we patch."""
    instance = telemetry.instrument(StrandsInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))


def test_run_sync(agent, telemetry):
    """One call gives one agent, its model calls priced once, and its tool."""
    assert str(agent("Weather in Paris?")).strip() == "Sunny"
    spans = telemetry.spans()
    assert tree(spans) == ONE_RUN
    assert all(
        span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        for span in by_operation(spans, "chat")
    )
    (run,) = by_operation(spans, "invoke_agent")
    assert run.attributes["gen_ai.usage.input_tokens"] == 2000
    assert run.attributes["gen_ai.request.model"] == "priced-model"
    assert "Paris" in str(run.attributes["gen_ai.input.messages"])
    assert "Sunny" in str(run.attributes["gen_ai.output.messages"])
    assert "gen_ai.usage.cost" not in run.attributes
    (call,) = by_operation(spans, "execute_tool")
    assert call.attributes["gen_ai.tool.call.arguments"] == {"city": "Paris"}
    (part,) = call.attributes["gen_ai.tool.call.result"]["parts"]
    assert part["content"] == "Sunny in Paris"
    assert call.attributes["gen_ai.tool.description"] == "Tell the weather."


async def test_stream(agent, telemetry):
    """Streaming looks the same, and the next run counts only its own tokens."""
    for _ in range(2):
        events = [event async for event in agent.stream_async("Weather in Paris?")]
        assert "result" in events[-1]
    runs = by_operation(telemetry.spans(), "invoke_agent")
    assert len(runs) == 2
    # The first run called the model twice, the second answers from history.
    tokens = [run.attributes["gen_ai.usage.input_tokens"] for run in runs]
    assert tokens == [2000, 1000]


def test_errors(agent, telemetry, server):
    """A failed model call fails the run and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(Exception, match="400"):
        agent("hi")
    chat, run = telemetry.spans()
    assert chat.name == "chat priced-model"
    assert run.attributes["error.type"]
    assert not run.status.is_ok


def test_tool_error(telemetry, server):
    """A failed tool fails its span only."""
    telemetry.instrument(StrandsInstrumentor)
    make_agent(server, [broken])("Weather in Paris?")
    call, run = telemetry.spans()
    assert call.attributes["error.type"] == "RuntimeError"
    assert run.status.is_unset


def test_content_off(telemetry, server):
    """No prompt, answer or tool data is recorded."""
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(
        StrandsInstrumentor, content_capturing_mode=ContentCapturingMode.NO_CONTENT
    )
    make_agent(server)("Weather in Paris?")
    assert tree(telemetry.spans()) == ONE_RUN
    ours = [
        span.to_json()
        for span in telemetry.spans()
        if span.attributes["gen_ai.operation.name"] != "chat"
    ]
    assert not any(t in "".join(ours) for t in ("Paris", "Sunny", "Be brief"))


def test_graph(telemetry, server):
    """A graph is the workflow around its agents."""
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(StrandsInstrumentor)
    builder = GraphBuilder()
    builder.add_node(make_agent(server, (), "first"), "first")
    builder.add_node(make_agent(server, (), "second"), "second")
    builder.add_edge("first", "second")
    builder.set_graph_id("trip")
    builder.build()("hi")
    spans = telemetry.spans()
    assert tree(spans) == {
        "invoke_workflow trip": 1,
        "invoke_workflow trip > invoke_agent first": 1,
        "invoke_workflow trip > invoke_agent second": 1,
        "invoke_agent first > chat priced-model": 1,
        "invoke_agent second > chat priced-model": 1,
    }


class HomeMadeModel(Model):
    """A model no provider client is behind."""

    def update_config(self, **model_config):
        """Unused."""

    def get_config(self):
        """Return the settings."""
        return {"model_id": "priced-model"}

    def structured_output(self, output_model, prompt, system_prompt=None, **kwargs):
        """Unused."""

    async def stream(self, *args, **kwargs):
        """Answer, reporting cached tokens apart from the input."""
        yield {"messageStart": {"role": "assistant"}}
        yield {"contentBlockStart": {"start": {}}}
        yield {"contentBlockDelta": {"delta": {"text": "Sunny"}}}
        yield {"contentBlockStop": {}}
        yield {"messageStop": {"stopReason": "end_turn"}}
        usage = {
            "inputTokens": 600,
            "outputTokens": 100,
            "totalTokens": 1100,
            "cacheReadInputTokens": 400,
        }
        yield {"metadata": {"usage": usage, "metrics": {"latencyMs": 1}}}


def test_model_without_a_client(telemetry):
    """A model nothing else covers is recorded here."""
    telemetry.instrument(StrandsInstrumentor)
    Agent(model=HomeMadeModel(), name="helper", callback_handler=None)("hi")
    assert tree(telemetry.spans()) == {
        "invoke_agent helper": 1,
        "invoke_agent helper > chat priced-model": 1,
    }
    (chat,) = by_operation(telemetry.spans(), "chat")
    assert chat.attributes["gen_ai.usage.input_tokens"] == 1000
    assert chat.attributes["gen_ai.usage.cache_read.input_tokens"] == 400
    assert chat.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert "Sunny" in str(chat.attributes["gen_ai.output.messages"])


def test_mcp_tool_is_one_execution(telemetry, server):
    """An MCP tool gives one execution, with the server's span beneath it."""
    telemetry.instrument(StrandsInstrumentor)
    telemetry.instrument(MCPInstrumentor)
    with (
        weather_agent.mcp_weather() as url,
        MCPClient(lambda: streamable_http_client(url)) as client,
    ):
        make_agent(server, client.list_tools_sync())("Weather in Paris?")
    check_mcp_execution(telemetry.spans())


def test_uninstrument_gives_strands_its_tracer_back(telemetry):
    """Strands' own telemetry works again afterwards."""
    before = dict(vars(get_tracer()))
    telemetry.instrument(StrandsInstrumentor).uninstrument()
    assert vars(get_tracer()) == before
