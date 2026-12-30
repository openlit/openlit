"""Cohere chat, embeddings and transcription, against a local server."""

from importlib import import_module

import pytest

from openlit.instrumentation.cohere import CohereInstrumentor

cohere = pytest.importorskip("cohere")

MESSAGES = [
    {"role": "user", "content": "Weather in Paris?"},
    {
        "role": "tool",
        "tool_call_id": "t0",
        "content": [{"type": "text", "text": "21C"}],
    },
]
USAGE = {
    "billed_units": {"input_tokens": 1000.0, "output_tokens": 100.0},
    "tokens": {"input_tokens": 1500.0, "output_tokens": 120.0},
    "cached_tokens": 400.0,
}
TOOL = {
    "id": "t1",
    "type": "function",
    "function": {"name": "weather", "arguments": '{"city":'},
}


def reply(path, body):
    """Answer like Cohere."""
    if "embed" in path:
        meta = {"billed_units": {"input_tokens": 1000}}
        return {
            "id": "e1",
            "response_type": "embeddings_by_type",
            "embeddings": {"float": [[0.1]]},
            "texts": ["a"],
            "meta": meta,
        }
    if "transcriptions" in path:
        return {"text": "hello", "duration": 3.0}
    if not body.get("stream"):
        blocks = [
            {"type": "thinking", "thinking": "Hmm"},
            {"type": "text", "text": "Sunny"},
        ]
        return {
            "id": "r1",
            "finish_reason": "COMPLETE",
            "message": {"role": "assistant", "content": blocks},
            "usage": USAGE,
        }

    def content(index, **value):
        return {
            "type": "content-delta",
            "index": index,
            "delta": {"message": {"content": value}},
        }

    def tool(kind, value):
        return {
            "type": kind,
            "index": 0,
            "delta": {"message": {"tool_calls": value}},
        }

    return [
        {"type": "message-start", "id": "r1", "delta": {"message": {}}},
        {
            "type": "tool-plan-delta",
            "delta": {"message": {"tool_plan": "I will look"}},
        },
        content(0, text="Let me "),
        content(0, text="check"),
        tool("tool-call-start", TOOL),
        tool("tool-call-delta", {"function": {"arguments": '"Paris"}'}}),
        {
            "type": "message-end",
            "delta": {"finish_reason": "TOOL_CALL", "usage": USAGE},
        },
    ]


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(CohereInstrumentor)
    server.reply = reply
    return cohere.ClientV2(api_key="test", base_url=server.url, max_retries=0)


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(CohereInstrumentor)
    for patch in instance.patches:
        import_module(patch.module)
    assert len(instance._patched) == len(instance.patches)


def test_chat(client, telemetry):
    """Cohere's own names for settings and results are understood."""
    client.chat(model="priced-model", messages=MESSAGES, p=0.5, k=3)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "cohere"
    assert attributes["server.address"] == "127.0.0.1"
    assert attributes["gen_ai.request.top_p"] == 0.5
    assert attributes["gen_ai.request.top_k"] == 3
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 400
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
    (message,) = attributes["gen_ai.output.messages"]
    assert [part["type"] for part in message["parts"]] == ["reasoning", "text"]
    assert attributes["gen_ai.input.messages"][1]["parts"][0]["id"] == "t0"


def test_stream(client, telemetry):
    """The tool plan, text and tool calls are joined."""
    stream = client.chat_stream(model="priced-model", messages=MESSAGES)
    assert len(list(stream)) == 7
    (span,) = telemetry.spans()
    (message,) = span.attributes["gen_ai.output.messages"]
    plan, said, tool = message["parts"]
    assert (plan["content"], said["content"]) == ("I will look", "Let me check")
    assert (tool["id"], tool["arguments"]) == ("t1", {"city": "Paris"})
    assert span.attributes["gen_ai.response.finish_reasons"] == ("tool_call",)
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)


def test_missing_usage(client, telemetry, server):
    """A response without usage is still recorded."""
    server.reply = lambda path, body: {
        **reply(path, body),
        "usage": None,
        "message": {"role": "assistant"},
    }
    client.chat(model="priced-model", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert span.status.is_ok
    assert "gen_ai.usage.input_tokens" not in span.attributes


def test_embeddings_and_transcription(client, telemetry):
    """Each batch of ``embed_stream`` is a request of its own."""
    client.embed(
        model="priced-embedding",
        texts=["a"],
        input_type="search_query",
        embedding_types=["float"],
        output_dimension=8,
    )
    list(
        client.embed_stream(
            model="m",
            texts=["a", "b"],
            input_type="search_query",
            embedding_types=["float"],
            batch_size=1,
        )
    )
    client.audio.transcriptions.create(
        model="priced-audio", language="en", file=("a.wav", b"x")
    )
    embedding, _, _, transcript = telemetry.spans()
    assert embedding.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert embedding.attributes["gen_ai.embeddings.dimension.count"] == 8
    assert embedding.attributes["gen_ai.request.encoding_formats"] == ("float",)
    assert transcript.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(cohere.InternalServerError):
        client.chat(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert "InternalServerError" in span.attributes["error.type"]


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(CohereInstrumentor)
    server.reply = reply
    client = cohere.AsyncClientV2(api_key="test", base_url=server.url)
    await client.chat(model="m", messages=MESSAGES)
    stream = client.chat_stream(model="m", messages=MESSAGES)
    assert len([event async for event in stream]) == 7
    await client.embed(model="m", texts=["a"], input_type="search_query")
    names = [span.name for span in telemetry.spans()]
    assert names == ["chat m", "chat m", "embeddings m"]


def test_version_one(telemetry, server):
    """The first version of the client is recorded the same way."""
    telemetry.instrument(CohereInstrumentor)
    answer = {
        "generation_id": "g1",
        "text": "Sunny",
        "finish_reason": "COMPLETE",
        "meta": {"billed_units": {"input_tokens": 1000.0, "output_tokens": 100.0}},
    }
    server.reply = lambda path, body: answer
    client = cohere.Client(api_key="test", base_url=server.url)
    client.chat(model="priced-model", message="Weather?", preamble="Be brief")
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"
    assert "Weather?" in str(attributes["gen_ai.input.messages"])
