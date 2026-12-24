"""Pydantic AI agents over the real OpenAI client, against a local server."""

import json

import pytest
import weather_agent
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
from opentelemetry.util.genai.types import ContentCapturingMode
from weather_agent import by_operation, check_mcp_execution, tree, weather

from openlit.instrumentation.mcp import MCPInstrumentor
from openlit.instrumentation.pydantic_ai import PydanticAIInstrumentor

pytest.importorskip("pydantic_ai")
# pylint: disable=wrong-import-position
from pydantic_ai import Agent
from pydantic_ai.direct import model_request
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.openai import OpenAIProvider

ONE_RUN = {
    "invoke_agent helper": 1,
    "invoke_agent helper > chat priced-model": 2,
    "invoke_agent helper > execute_tool weather": 1,
}


@pytest.fixture(name="model")
def _model(telemetry, server):
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(PydanticAIInstrumentor)
    server.reply = weather_agent.reply
    provider = OpenAIProvider(base_url=server.url, api_key="test")
    provider.client.max_retries = 0
    return OpenAIChatModel("priced-model", provider=provider)


@pytest.fixture(name="agent")
def _agent(model):
    return Agent(model, name="helper", instructions="Be brief", tools=[weather])


def test_every_patch_applies(telemetry):
    """The library still has both places that open a model span."""
    assert len(telemetry.instrument(PydanticAIInstrumentor)._patched) == 2


def test_run_sync(agent, telemetry):
    """One call gives one agent, its model calls priced once, and its tool."""
    assert agent.run_sync("Weather in Paris?").output == "Sunny"
    spans = telemetry.spans()
    assert tree(spans) == ONE_RUN
    for span in by_operation(spans, "chat"):
        assert span.attributes["gen_ai.usage.input_tokens"] == 1000
        assert span.attributes["gen_ai.usage.cache_read.input_tokens"] == 400
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        assert "Paris" in span.attributes["gen_ai.input.messages"]
    (run,) = by_operation(spans, "invoke_agent")
    assert run.attributes["gen_ai.usage.input_tokens"] == 2000
    assert "gen_ai.usage.cost" not in run.attributes
    (tool,) = by_operation(spans, "execute_tool")
    assert "Paris" in tool.attributes["gen_ai.tool.call.arguments"]
    assert tool.attributes["gen_ai.tool.call.result"] == {"value": "Sunny in Paris"}
    (duration,) = telemetry.metrics()["gen_ai.client.inference.duration"]
    assert duration.count == 2
    assert duration.attributes["gen_ai.request.model"] == "priced-model"
    metrics = telemetry.metrics()
    assert metrics["gen_ai.invoke_agent.tool_calls"][0].sum == 1
    assert metrics["gen_ai.invoke_agent.inference_calls"][0].sum == 2
    assert metrics["gen_ai.client.inference.operation.input_tokens"][0].sum == 2000
    assert not {"gen_ai.client.token.usage", "operation.cost"} & metrics.keys()
    assert run.attributes["gen_ai.agent.invocation.root"] is True
    assert run.attributes["gen_ai.system_instructions"]
    assert not [k for k in run.attributes if k.startswith("logfire.")]


async def test_stream(agent, telemetry):
    """A streamed run looks the same."""
    async with agent.run_stream("Weather in Paris?") as result:
        assert [text async for text in result.stream_text()][-1] == "Sunny"
    assert tree(telemetry.spans()) == ONE_RUN
    assert all(
        span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        for span in by_operation(telemetry.spans(), "chat")
    )


async def test_direct_model_request(model, telemetry):
    """A model called without an agent is recorded once."""
    await model_request(model, [ModelRequest.user_text_prompt("hi")])
    assert tree(telemetry.spans()) == {"chat priced-model": 1}


async def test_error(agent, telemetry, server):
    """A failed model call fails the spans around it and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(ModelHTTPError):
        await agent.run("hi")
    chat, run = telemetry.spans()
    assert not chat.status.is_ok
    assert not run.status.is_ok
    (duration,) = telemetry.metrics()["gen_ai.client.inference.duration"]
    assert duration.attributes["error.type"].endswith("Error")


async def test_content_off(telemetry, server):
    """No prompt, answer or tool data is recorded."""
    telemetry.instrument(
        PydanticAIInstrumentor, content_capturing_mode=ContentCapturingMode.NO_CONTENT
    )
    server.reply = weather_agent.reply
    provider = OpenAIProvider(base_url=server.url, api_key="test")
    agent = Agent(
        OpenAIChatModel("priced-model", provider=provider),
        name="helper",
        instructions="Be brief",
        tools=[weather],
    )
    await agent.run("Weather in Paris?")
    assert tree(telemetry.spans()) == ONE_RUN
    recorded = "".join(span.to_json() for span in telemetry.spans())
    assert "Paris" not in recorded
    assert "Sunny" not in recorded
    assert "Be brief" not in recorded


async def test_mcp_tool_is_one_execution(model, telemetry):
    """An MCP tool gives one execution, with the server's span beneath it."""
    pytest.importorskip("fastmcp")
    from pydantic_ai.mcp import MCPToolset  # pylint: disable=import-outside-toplevel

    telemetry.instrument(MCPInstrumentor)
    with weather_agent.mcp_weather() as url:
        agent = Agent(model, name="helper", toolsets=[MCPToolset(url)])
        await agent.run("Weather in Paris?")
    check_mcp_execution(telemetry.spans())


@pytest.mark.parametrize("output", [False, 0])
def test_falsy_output(telemetry, output):
    """False and zero are answers."""
    telemetry.instrument(PydanticAIInstrumentor)

    def answer(_messages, info):
        return ModelResponse(
            [ToolCallPart(info.output_tools[0].name, {"response": output})]
        )

    agent = Agent(FunctionModel(answer), name="helper", output_type=type(output))
    assert agent.run_sync("Hi").output is output
    (run,) = by_operation(telemetry.spans(), "invoke_agent")
    assert json.loads(run.attributes["final_result"]) is output
