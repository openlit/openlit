"""Groq chat and audio, against a local server."""

import pytest

from openlit.instrumentation.groq import GroqInstrumentor

groq = pytest.importorskip("groq")

MESSAGES = [
    {"role": "system", "content": "Be brief"},
    {"role": "user", "content": "Weather in Paris?"},
]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def completion(_path, body):
    """Answer a chat request, streaming if asked."""
    base = {"id": "r1", "created": 1, "model": body["model"]}
    if not body.get("stream"):
        message = {"role": "assistant", "content": "Sunny"}
        choice = {"index": 0, "finish_reason": "stop", "message": message}
        return {
            **base,
            "object": "chat.completion",
            "choices": [choice],
            "usage": USAGE,
        }

    def chunk(delta, finish=None, usage=None):
        choice = {"index": 0, "delta": delta, "finish_reason": finish}
        return {
            **base,
            "object": "chat.completion.chunk",
            "choices": [choice],
            "usage": usage,
        }

    def tool(**function):
        return {"tool_calls": [{"index": 0, "id": "t1", "function": function}]}

    return [
        chunk({"role": "assistant", "content": "Let me "}),
        chunk({"content": "check"}),
        chunk(tool(name="weather", arguments='{"city":')),
        chunk(tool(arguments='"Paris"}')),
        chunk({}, "tool_calls", USAGE),
    ]


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(GroqInstrumentor)
    server.reply = completion
    return groq.Groq(api_key="test", base_url=server.url, max_retries=0)


def test_chat(client, telemetry):
    """A plain call records the request, the response and its cost."""
    client.chat.completions.create(
        model="priced-model", messages=MESSAGES, temperature=0.5
    )
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "groq"
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"
    assert attributes["openlit.agent.version_hash"]


def test_stream_is_put_back_together(client, telemetry):
    """Text and tool calls split across chunks are joined."""
    stream = client.chat.completions.create(
        model="priced-model", messages=MESSAGES, stream=True
    )
    assert len(list(stream)) == 5
    (span,) = telemetry.spans()
    (message,) = span.attributes["gen_ai.output.messages"]
    said, tool = message["parts"]
    assert said["content"] == "Let me check"
    assert (tool["name"], tool["arguments"]) == ("weather", {"city": "Paris"})
    assert span.attributes["gen_ai.response.finish_reasons"] == ("tool_call",)
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert span.attributes["gen_ai.response.time_to_first_chunk"] > 0


def test_stream_usage_under_its_own_key(client, telemetry, server):
    """Groq's streams have the token counts under ``x_groq``."""

    def reply(path, body):
        first, *chunks, last = completion(path, body)
        first["x_groq"] = {"id": "req_1"}
        last["x_groq"] = {"id": "req_1", "usage": last.pop("usage")}
        return [first, *chunks, last]

    server.reply = reply
    list(
        client.chat.completions.create(
            model="priced-model", messages=MESSAGES, stream=True
        )
    )
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000
    assert span.attributes["gen_ai.usage.output_tokens"] == 100
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)


def test_closing_a_stream_early_ends_its_span(client, telemetry):
    """A consumer that stops reading still leaves a finished span."""
    with client.chat.completions.create(
        model="priced-model", messages=MESSAGES, stream=True
    ) as stream:
        next(iter(stream))
    assert len(telemetry.spans()) == 1


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(groq.InternalServerError):
        client.chat.completions.create(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert not span.status.is_ok
    assert "InternalServerError" in span.attributes["error.type"]


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(GroqInstrumentor)
    server.reply = completion
    client = groq.AsyncGroq(api_key="test", base_url=server.url)
    await client.chat.completions.create(model="m", messages=MESSAGES)
    stream = await client.chat.completions.create(
        model="m", messages=MESSAGES, stream=True
    )
    assert len([chunk async for chunk in stream]) == 5
    assert [span.name for span in telemetry.spans()] == ["chat m", "chat m"]


def test_audio(client, telemetry, server):
    """Speech is priced by character and transcription by second."""
    server.reply = lambda path, body: {"text": "hello", "duration": 3.0}
    client.audio.speech.create(
        model="priced-audio", input="x" * 1000, voice="v", response_format="wav"
    )
    client.audio.transcriptions.create(model="priced-audio", file=("a.wav", b"x"))
    speech, transcript = telemetry.spans()
    assert speech.attributes["gen_ai.output.type"] == "speech"
    assert speech.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert transcript.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)


def test_embeddings(client, telemetry, server):
    """Embeddings are recorded and priced."""
    server.reply = lambda path, body: {
        "object": "list",
        "model": "priced-embedding",
        "data": [{"object": "embedding", "index": 0, "embedding": [0.1]}],
        "usage": {"prompt_tokens": 1000, "total_tokens": 1000},
    }
    client.embeddings.create(model="priced-embedding", input="x")
    (span,) = telemetry.spans()
    assert span.name == "embeddings priced-embedding"
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
