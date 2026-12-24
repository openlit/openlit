"""AssemblyAI transcription, speech and chat, against a local server."""

import httpx
import pytest

from openlit.instrumentation.assemblyai import AssemblyAIInstrumentor

aai = pytest.importorskip("assemblyai")

AUDIO = "https://example.com/a.mp3"


@pytest.fixture(name="settings")
def fixture_settings(telemetry, server):
    """Instrument AssemblyAI and aim it at the server."""
    instance = telemetry.instrument(AssemblyAIInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    server.reply = lambda path, body: {
        "id": "t1",
        "status": "completed",
        "text": "hello",
        "audio_url": AUDIO,
        "audio_duration": 3,
        "speech_model_used": "priced-audio",
    }
    return aai.Settings(
        api_key="secret",
        base_url=server.url,
        sync_base_url=server.url,
        llm_gateway_base_url=server.url,
        tts_base_url=server.url,
        polling_interval=0.1,
    )


def check_transcript(telemetry):
    """Check the one span a transcription makes."""
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "generate_content best"
    assert attributes["gen_ai.provider.name"] == "assemblyai"
    assert attributes["gen_ai.response.id"] == "t1"
    assert attributes["gen_ai.response.model"] == "priced-audio"
    assert attributes["server.address"] == "127.0.0.1"
    assert "hello" in str(attributes["gen_ai.output.messages"])
    # By length of the audio, not of its URL.
    assert attributes["gen_ai.usage.cost"] == pytest.approx(3.0)
    assert "secret" not in str(attributes)


@pytest.mark.parametrize("background", [False, True])
def test_transcribe(settings, telemetry, background):
    """One span covers submitting the job and waiting for it."""
    transcriber = aai.Transcriber(
        client=aai.Client(settings=settings),
        config=aai.TranscriptionConfig(speech_model="best"),
    )
    if background:
        transcript = transcriber.transcribe_async(AUDIO).result()
    else:
        transcript = transcriber.transcribe(AUDIO)
    assert transcript.text == "hello"
    check_transcript(telemetry)


async def test_async_transcribe(settings, telemetry):
    """The same through the async client."""
    async with aai.AsyncClient(settings=settings) as client:
        config = aai.TranscriptionConfig(speech_model="best")
        await aai.AsyncTranscriber(client=client).transcribe(AUDIO, config=config)
    check_transcript(telemetry)


def test_failed_job(settings, telemetry, server):
    """A job that failed is an error, though nothing raises."""
    server.reply = lambda path, body: {
        "id": "t1",
        "status": "error",
        "error": "Bad audio",
        "audio_url": AUDIO,
    }
    aai.Transcriber(client=aai.Client(settings=settings)).transcribe(AUDIO)
    (span,) = telemetry.spans()
    assert span.attributes["error.type"] == "transcript_error"
    assert span.status.description == "Bad audio"


def test_error(settings, telemetry, server):
    """A failed request is marked as an error and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(aai.types.TranscriptError):
        aai.Transcriber(client=aai.Client(settings=settings)).transcribe(AUDIO)
    (span,) = telemetry.spans()
    assert "TranscriptError" in span.attributes["error.type"]


async def test_short_audio(settings, telemetry, monkeypatch):
    """The API for short audio answers at once, with milliseconds."""
    answer = {
        "text": "hello",
        "confidence": 1.0,
        "audio_duration_ms": 3000,
        "session_id": "s1",
    }

    async def send_async(_transport, _request):
        return httpx.Response(200, json=answer)

    # It uploads in chunks, which the local server cannot read.
    monkeypatch.setattr(
        httpx.HTTPTransport,
        "handle_request",
        lambda _transport, _request: httpx.Response(200, json=answer),
    )
    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send_async)
    config = aai.SyncTranscriptionConfig(model="priced-audio")
    client = aai.Client(settings=settings)
    aai.SyncTranscriber(client=client).transcribe(b"audio", config=config)
    async with aai.AsyncClient(settings=settings) as client:
        transcriber = aai.AsyncSyncTranscriber(client=client)
        await transcriber.transcribe(b"audio", config=config)
    spans = telemetry.spans()
    assert len(spans) == 2
    for span in spans:
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)
        assert "hello" in str(span.attributes["gen_ai.output.messages"])


async def test_speech(settings, telemetry):
    """Speech is priced by its number of characters."""
    config = aai.TTSConfig(voice_id="aai-michael", model_id="priced-audio")
    client = aai.Client(settings=settings)
    aai.TextToSpeech(client=client).synthesize("a" * 500, config)
    async with aai.AsyncClient(settings=settings) as client:
        await aai.AsyncTextToSpeech(client=client).synthesize("a" * 500, config)
    spans = telemetry.spans()
    assert len(spans) == 2
    for span in spans:
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.5)


@pytest.mark.parametrize("stream", [False, True])
async def test_gateway(settings, telemetry, server, stream):
    """Chat through the gateway, whole or streamed."""
    usage = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}
    content = {"role": "assistant", "content": "Sunny"}
    choice = {"index": 0, "finish_reason": "stop"}
    chunk = {"id": "g1", "object": "chunk", "created": 1, "model": "priced-model"}
    server.reply = lambda path, body: (
        [
            {**chunk, "choices": [{**choice, "delta": content}]},
            {**chunk, "choices": [], "usage": usage},
        ]
        if stream
        else {
            "request_id": "g1",
            "choices": [{**choice, "message": content}],
            "usage": usage,
        }
    )
    request = {
        "model": "priced-model",
        "messages": [{"role": "user", "content": "Weather?"}],
        "max_tokens": 50,
        "stream": stream,
    }
    client = aai.Client(settings=settings)
    result = aai.LLMGateway(client=client).chat.completions.create(**request)
    if stream:
        assert len(list(result)) == 2
    async with aai.AsyncClient(settings=settings) as client:
        gateway = aai.AsyncLLMGateway(client=client)
        result = await gateway.chat.completions.create(**request)
        if stream:
            assert len([chunk async for chunk in result]) == 2
    spans = telemetry.spans()
    assert len(spans) == 2
    for span in spans:
        assert span.name == "chat priced-model"
        assert span.attributes["gen_ai.request.max_tokens"] == 50
        assert span.attributes["gen_ai.usage.input_tokens"] == 1000
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        assert span.attributes["server.address"] == "127.0.0.1"
        assert "Sunny" in str(span.attributes["gen_ai.output.messages"])
        assert span.attributes["gen_ai.response.id"] == "g1"
