"""Together AI chat, completions, embeddings, images and audio."""

from importlib import import_module

import pytest

from openlit.instrumentation.together import TogetherInstrumentor

together = pytest.importorskip("together")

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def reply(path, body):
    """Answer like Together."""
    base = {"id": "r1", "created": 1, "model": "real-model"}
    if "embeddings" in path:
        data = [{"index": 0, "object": "embedding", "embedding": [0.1]}]
        return {"object": "list", "model": "real-model", "data": data}
    if "images" in path:
        return {**base, "object": "list", "data": [{"index": 0, "url": "u"}]}
    if "audio" in path:
        return {"text": "hello", "duration": 3.0}
    chat = "chat" in path
    if not body.get("stream"):
        said = {"message": {"role": "assistant", "content": "Sunny"}}
        choice = {"index": 0, "finish_reason": "stop"}
        choice.update(said if chat else {"text": "Sunny"})
        return {**base, "choices": [choice], "usage": USAGE}

    def chunk(word, finish=None, usage=None):
        delta = {"role": "assistant", "content": word}
        choice = {"index": 0, "delta": delta, "text": word, "finish_reason": finish}
        return {**base, "choices": [choice], "usage": usage}

    return [chunk("Sun"), chunk("ny", "stop", USAGE)]


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(TogetherInstrumentor)
    server.reply = reply
    return together.Together(api_key="test", base_url=server.url, max_retries=0)


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(TogetherInstrumentor)
    for patch in instance.patches:
        import_module(patch.module)
    assert len(instance._patched) == len(instance.patches)


@pytest.mark.parametrize("stream", [False, True])
def test_chat(client, telemetry, server, stream):
    """Plain and streamed calls record the same thing."""
    result = client.chat.completions.create(
        model="priced-model", messages=MESSAGES, max_tokens=9, stream=stream
    )
    if stream:
        assert len(list(result)) == 2
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "together"
    assert attributes["server.port"] == int(server.url.rpartition(":")[2])
    assert attributes["gen_ai.request.max_tokens"] == 9
    assert attributes["gen_ai.response.model"] == "real-model"
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    (message,) = attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == "Sunny"


@pytest.mark.parametrize("stream", [False, True])
def test_text_completion(client, telemetry, stream):
    """Text completions keep their prompt and text."""
    result = client.completions.create(model="m", prompt="It is", stream=stream)
    if stream:
        assert len(list(result)) == 2
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "text_completion m"
    assert attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "It is"
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"
    assert attributes["gen_ai.usage.input_tokens"] == 1000


def test_embeddings_and_audio(client, telemetry):
    """Transcripts are priced by length."""
    client.embeddings.create(model="m", input="a")
    client.audio.transcriptions.create(model="priced-audio", file=("a.wav", b"x"))
    client.audio.translations.create(model="priced-audio", file=("a.wav", b"x"))
    client.audio.speech.create(model="priced-audio", input="a" * 1000, voice="v")
    embedding, transcript, translation, speech = telemetry.spans()
    assert embedding.name == "embeddings m"
    assert transcript.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)
    assert translation.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)
    assert speech.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)


def test_image(client, telemetry, monkeypatch):
    """Images are priced by the megapixel."""
    from openlit._pricing import pricing

    prices = {"flux": {"standard": {"1000000": 0.5}}}
    monkeypatch.setattr(pricing, "_find", lambda kind, model: prices.get(model))
    client.images.generate(model="flux", prompt="cat", width=2000, height=1000, n=2)
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.output.type"] == "image"
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(2.0)


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(together.InternalServerError):
        client.chat.completions.create(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert "InternalServerError" in span.attributes["error.type"]


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(TogetherInstrumentor)
    server.reply = reply
    client = together.AsyncTogether(api_key="test", base_url=server.url)
    await client.chat.completions.create(model="m", messages=MESSAGES)
    stream = await client.chat.completions.create(
        model="m", messages=MESSAGES, stream=True
    )
    assert len([chunk async for chunk in stream]) == 2
    await client.embeddings.create(model="m", input="a")
    names = [span.name for span in telemetry.spans()]
    assert names == ["chat m", "chat m", "embeddings m"]
