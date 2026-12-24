"""AI21 chat and conversational RAG, against a local server."""

import pytest

from openlit.instrumentation.ai21 import AI21Instrumentor

ai21 = pytest.importorskip("ai21")
from ai21.models.chat import SystemMessage, UserMessage

MESSAGES = [SystemMessage(content="Be brief"), UserMessage(content="Weather?")]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def reply(path, body):
    """Answer like AI21."""
    if "conversational-rag" in path:
        return {
            "id": "r2",
            "choices": [{"role": "assistant", "content": "From the library"}],
            "search_queries": [],
            "context_retrieved": True,
            "answer_in_context": True,
            "sources": [],
        }
    if body.get("stream"):
        return [
            {"id": "r1", "choices": [{"index": 0, "delta": {"content": "Sun"}}]},
            {
                "id": "r1",
                "choices": [
                    {"index": 0, "delta": {"content": "ny"}, "finish_reason": "stop"}
                ],
                "usage": USAGE,
            },
        ]
    message = {
        "role": "assistant",
        "tool_calls": [
            {
                "id": "t1",
                "type": "function",
                "function": {"name": "weather", "arguments": '{"city": "Paris"}'},
            }
        ],
    }
    return {
        "id": "r1",
        "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls"}],
        "usage": USAGE,
    }


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(AI21Instrumentor)
    server.reply = reply
    return ai21.AI21Client(api_key="test", api_host=server.url, num_retries=1)


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(AI21Instrumentor)
    assert len(instance._patched) == len(instance.patches)


def test_chat(client, telemetry, server):
    """Settings, tool calls, usage and cost are recorded."""
    client.chat.completions.create(
        model="priced-model", messages=MESSAGES, max_tokens=9, top_p=0.5
    )
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "ai21"
    assert attributes["server.port"] == int(server.url.rpartition(":")[2])
    assert attributes["gen_ai.request.max_tokens"] == 9
    assert "gen_ai.request.temperature" not in attributes
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert [m["role"] for m in attributes["gen_ai.input.messages"]] == [
        "system",
        "user",
    ]
    (part,) = attributes["gen_ai.output.messages"][0]["parts"]
    assert (part["name"], part["arguments"]) == ("weather", {"city": "Paris"})


def test_stream(client, telemetry):
    """A stream is one span with the joined text."""
    stream = client.chat.completions.create(
        model="priced-model", messages=MESSAGES, stream=True
    )
    assert len(list(stream)) == 2
    (span,) = telemetry.spans()
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == "Sunny"
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)


def test_rag(client, telemetry):
    """RAG answers have no model or usage, but do have text."""
    client.beta.conversational_rag.create(messages=MESSAGES)
    (span,) = telemetry.spans()
    assert span.name == "chat"
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == "From the library"


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 422
    with pytest.raises(ai21.AI21APIError):
        client.chat.completions.create(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert not span.status.is_ok


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(AI21Instrumentor)
    server.reply = reply
    client = ai21.AsyncAI21Client(api_key="test", api_host=server.url)
    await client.chat.completions.create(model="m", messages=MESSAGES)
    stream = await client.chat.completions.create(
        model="m", messages=MESSAGES, stream=True
    )
    assert len([chunk async for chunk in stream]) == 2
    await client.beta.conversational_rag.create(messages=MESSAGES)
    assert [span.name for span in telemetry.spans()] == ["chat m", "chat m", "chat"]
