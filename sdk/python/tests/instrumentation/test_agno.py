"""Agno agents over the real OpenAI client, against a local server."""

import pytest
from opentelemetry.instrumentation.genai.agno import AgnoInstrumentor
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor

agno = pytest.importorskip("agno.agent")
models = pytest.importorskip("agno.models.openai")


@pytest.mark.parametrize("how", [{}, {"stream": True}])
async def test_agent_that_streams(telemetry, server, how):
    """Streaming can be a setting of the agent, not only of the call."""
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(AgnoInstrumentor)
    base = {"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m"}
    server.reply = lambda _path, _body: [
        {**base, "choices": [{"index": 0, "delta": {"content": "Hi"}}]},
        {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
    ]
    model = models.OpenAIChat(id="m", api_key="test", base_url=server.url)
    agent = agno.Agent(name="helper", model=model, stream=True, telemetry=False)
    events = [event async for event in agent.arun("Hello", **how)]
    assert "Hi" in [event.content for event in events]
    agents = [s for s in telemetry.spans() if s.name == "invoke_agent helper"]
    assert len(agents) == 1
    assert "Hi" in str(agents[0].attributes["gen_ai.output.messages"])
