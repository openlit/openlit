"""OpenAI methods we add to the upstream instrumentation."""

import asyncio
import threading

import pytest
from opentelemetry.context import get_current
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor

from openlit.instrumentation.openai import OpenAIExtrasInstrumentor

openai = pytest.importorskip("openai")


def reply(path, _body):
    """Answer each endpoint."""
    if path.endswith("/images/generations"):
        return {"created": 1, "data": [{"url": "http://x"}]}
    if path.endswith("/moderations"):
        return {"id": "m1", "model": "omni", "results": [{"flagged": True}]}
    if path.endswith("/search"):
        item = {"file_id": "f1", "score": 0.9, "filename": "a", "content": []}
        return {"object": "page", "data": [{**item, "attributes": {}}]}
    if path.endswith("/videos"):
        return {"id": "v1", "model": "sora", "seconds": "4", "status": "queued"}
    return {"text": "hello", "duration": 3.0}


@pytest.fixture(name="options")
def _options(telemetry, server):
    instance = telemetry.instrument(OpenAIExtrasInstrumentor)
    assert len(instance._patched) == len(instance.patches)
    server.reply = reply
    return {"api_key": "test", "base_url": server.url, "max_retries": 0}


def test_media(options, telemetry):
    """Images, audio, video and moderation are each one span."""
    client = openai.OpenAI(**options)
    client.images.generate(model="priced-image", prompt="a cat", n=2)
    client.audio.speech.create(model="priced-audio", input="x" * 500, voice="alloy")
    client.audio.transcriptions.create(model="priced-audio", file=("a.wav", b"x"))
    client.videos.create(model="sora", prompt="a dog")
    client.moderations.create(model="omni", input="bad words")
    image, speech, transcript, video, moderation = telemetry.spans()
    assert image.name == "generate_content priced-image"
    assert image.attributes["gen_ai.output.type"] == "image"
    assert image.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert speech.attributes["gen_ai.usage.cost"] == pytest.approx(0.5)
    assert transcript.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)
    assert video.attributes["gen_ai.output.type"] == "video"
    assert moderation.name == "moderation omni"


def test_streamed_image(options, telemetry, server):
    """The event with the whole image has the usage."""
    usage = {"input_tokens": 9, "output_tokens": 196, "total_tokens": 205}
    server.reply = lambda _path, _body: [
        {"type": "image_generation.partial_image", "b64_json": "eA=="},
        {"type": "image_generation.completed", "b64_json": "eA==", "usage": usage},
    ]
    images = openai.OpenAI(**options).images
    list(images.generate(model="gpt-image-1", prompt="a cat", stream=True))
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 9
    assert span.attributes["gen_ai.usage.output_tokens"] == 196
    assert "gen_ai.response.time_to_first_chunk" in span.attributes


def test_vector_store_search(options, telemetry):
    """Search is a retrieval."""
    openai.OpenAI(**options).vector_stores.search("vs1", query="refunds")
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.operation.name"] == "retrieval"
    assert span.attributes["gen_ai.data_source.id"] == "vs1"
    assert span.attributes["gen_ai.retrieval.documents"][0]["id"] == "f1"


async def test_async_search_can_be_awaited_or_looped_over(options, telemetry):
    """Both ways of using the result keep working, one span each."""
    client = openai.AsyncOpenAI(**options)
    page = await client.vector_stores.search("vs1", query="refunds")
    assert page.data[0].file_id == "f1"
    found = [item async for item in client.vector_stores.search("vs1", query="x")]
    assert found[0].file_id == "f1"
    assert len(telemetry.spans()) == 2


def _chunk(delta, finish=None):
    choice = {"index": 0, "delta": delta, "finish_reason": finish}
    base = {"id": "c1", "object": "chat.completion.chunk", "created": 1, "model": "m"}
    return {**base, "choices": [choice]}


@pytest.mark.parametrize("how", ["close", "leave", "abandon"])
def test_chat_stream_the_app_stops_reading(how, telemetry, server):
    """The answer was interrupted, not wrong."""
    telemetry.instrument(OpenAIInstrumentor)
    server.reply = lambda _path, _body: [
        _chunk({"role": "assistant", "content": "a"}),
        _chunk({"content": "b"}),
        _chunk({}, "stop"),
    ]
    client = openai.OpenAI(api_key="test", base_url=server.url, max_retries=0)
    stream = client.chat.completions.create(
        model="m", messages=[{"role": "user", "content": "x"}], stream=True
    )
    if how == "leave":
        with stream:
            next(stream)
    else:
        next(stream)
        if how == "close":
            stream.close()
    del stream
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.response.finish_reasons"] == ("interrupted",)
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["finish_reason"] == "interrupted"


def test_estimates_stay_out_of_the_token_metrics(telemetry, server):
    """The conventions ask for that. A stream has no counts unless asked."""
    telemetry.instrument(OpenAIInstrumentor)
    server.reply = lambda _path, _body: [_chunk({"content": "a"}), _chunk({}, "stop")]
    client = openai.OpenAI(api_key="test", base_url=server.url, max_retries=0)
    messages = [{"role": "user", "content": "x"}]
    list(client.chat.completions.create(model="m", messages=messages, stream=True))
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] > 0
    counts = [
        point.sum
        for name, points in telemetry.metrics().items()
        if name.endswith("_tokens")
        for point in points
    ]
    # OpenTelemetry's package records none as zero.
    assert counts == [0, 0]


def test_chat_stream_read_to_the_end_or_failing(telemetry, server):
    """The provider's reason stays, and an error in the app's loop is one."""
    telemetry.instrument(OpenAIInstrumentor)
    server.reply = lambda _path, _body: [_chunk({"content": "a"}), _chunk({}, "stop")]
    client = openai.OpenAI(api_key="test", base_url=server.url, max_retries=0)
    request = {"model": "m", "messages": [{"role": "user", "content": "x"}]}
    list(client.chat.completions.create(**request, stream=True))
    with (
        pytest.raises(ValueError),
        client.chat.completions.create(**request, stream=True) as stream,
    ):
        next(stream)
        raise ValueError
    reasons = [
        s.attributes["gen_ai.response.finish_reasons"] for s in telemetry.spans()
    ]
    assert reasons == [("stop",), ("error",)]


async def test_cancelled_while_a_stream_is_set_up(telemetry, server):
    """The span ends, and what comes next is not beneath it."""
    telemetry.instrument(OpenAIInstrumentor)
    asked, go_on = threading.Event(), threading.Event()

    def wait(_path, _body):
        asked.set()
        go_on.wait(10)
        return []

    server.reply = wait
    client = openai.AsyncOpenAI(api_key="test", base_url=server.url, max_retries=0)
    before = get_current()
    with pytest.raises(TimeoutError):
        async with asyncio.timeout(0.5):
            await client.chat.completions.create(
                model="m", messages=[{"role": "user", "content": "x"}], stream=True
            )
    go_on.set()
    assert asked.is_set()
    assert get_current() == before
    (span,) = telemetry.spans()
    assert span.attributes["error.type"].endswith("CancelledError")
