"""Reka chat, against a local server."""

import json

import httpx
import pytest

from openlit.instrumentation.reka import RekaInstrumentor

reka = pytest.importorskip("reka")
from reka.client import AsyncReka, Reka
from reka.core.api_error import ApiError

CALL = {"id": "t1", "name": "weather", "parameters": {"city": "Paris"}}
MESSAGES = [
    reka.ChatMessage(role="user", content="Weather?"),
    reka.ChatMessage(role="assistant", tool_calls=[reka.ToolCall(**CALL)]),
    reka.ChatMessage(
        role="tool_output", content=[reka.ToolOutput(tool_call_id="t1", output="21C")]
    ),
]
USAGE = {"input_tokens": 1000, "output_tokens": 100}


BASE = {"id": "r1", "model": "real-model", "usage": USAGE}


def reply(_path, _body):
    """Answer like Reka."""
    message = {"role": "assistant", "content": "Sunny", "tool_calls": [CALL]}
    return {**BASE, "responses": [{"finish_reason": "stop", "message": message}]}


def streaming(*words):
    """Stream ``words``, without the closing event Reka's client cannot read."""

    def answer(_request):
        chunks = [
            {**BASE, "responses": [{"chunk": {"role": "assistant", "content": word}}]}
            for word in words
        ]
        events = "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks)
        return httpx.Response(
            200, text=events, headers={"content-type": "text/event-stream"}
        )

    return httpx.MockTransport(answer)


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(RekaInstrumentor)
    server.reply = reply
    return Reka(api_key="test", base_url=server.url)


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(RekaInstrumentor)
    assert len(instance._patched) == len(instance.patches)


def test_chat(client, telemetry):
    """Reka's messages and tool calls are translated."""
    client.chat.create(model="priced-model", messages=MESSAGES, top_k=3)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["server.address"] == "127.0.0.1"
    assert attributes["gen_ai.request.top_k"] == 3
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    _, asked, result = attributes["gen_ai.input.messages"]
    assert asked["parts"][0]["arguments"] == {"city": "Paris"}
    assert (result["role"], result["parts"][0]["response"]) == ("tool", "21C")
    said, tool = attributes["gen_ai.output.messages"][0]["parts"]
    assert (said["content"], tool["name"]) == ("Sunny", "weather")


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(ApiError):
        client.chat.create(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert "ApiError" in span.attributes["error.type"]


@pytest.mark.parametrize("words", [("Sun", "ny"), ("Sun", "Sunny")])
def test_stream(telemetry, words):
    """Chunks may hold the next piece, or all the text so far."""
    telemetry.instrument(RekaInstrumentor)
    http = httpx.Client(transport=streaming(*words))
    client = Reka(api_key="test", httpx_client=http)
    stream = client.chat.create_stream(model="priced-model", messages=MESSAGES)
    assert len(list(stream)) == 2
    (span,) = telemetry.spans()
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == "Sunny"
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(RekaInstrumentor)
    server.reply = reply
    client = AsyncReka(api_key="test", base_url=server.url)
    await client.chat.create(model="m", messages=MESSAGES)
    http = httpx.AsyncClient(transport=streaming("Sun", "ny"))
    client = AsyncReka(api_key="test", httpx_client=http)
    stream = client.chat.create_stream(model="m", messages=MESSAGES)
    assert len([chunk async for chunk in stream]) == 2
    assert [span.name for span in telemetry.spans()] == ["chat m", "chat m"]
