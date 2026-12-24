"""ElevenLabs speech and transcription, against a local server."""

import pytest

from openlit.instrumentation.elevenlabs import ElevenLabsInstrumentor

elevenlabs = pytest.importorskip("elevenlabs")

SPEECH = {"text": "a" * 500, "voice_id": "v1", "model_id": "priced-audio"}


@pytest.fixture(name="options")
def fixture_options(telemetry, server):
    """Instrument ElevenLabs and aim it at the server."""
    instance = telemetry.instrument(ElevenLabsInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    server.reply = lambda path, body: {
        "text": "hello",
        "transcription_id": "t1",
        "audio_duration_secs": 3.0,
        "language_code": "en",
        "language_probability": 1.0,
        "words": [],
    }
    return {"api_key": "secret", "base_url": server.url}


def check_speech(spans, count):
    """Check spans for 500 characters of speech."""
    assert len(spans) == count
    for span in spans:
        attributes = span.attributes
        assert span.name == "generate_content priced-audio"
        assert attributes["gen_ai.provider.name"] == "elevenlabs"
        assert attributes["gen_ai.output.type"] == "speech"
        assert attributes["server.address"] == "127.0.0.1"
        assert attributes["gen_ai.usage.cost"] == pytest.approx(0.5)
        assert "aaa" in str(attributes["gen_ai.input.messages"])
        assert "secret" not in str(attributes)


def test_speech(options, telemetry):
    """Speech is recorded once the audio has been read."""
    client = elevenlabs.ElevenLabs(**options)
    audio = client.text_to_speech.convert(**SPEECH)
    assert not telemetry.spans()
    assert b"".join(audio)
    assert b"".join(client.text_to_speech.stream(**SPEECH))
    lines = [{"text": "a" * 250, "voice_id": "v1"}] * 2
    dialogue = client.text_to_dialogue.convert(inputs=lines, model_id="priced-audio")
    assert b"".join(dialogue)
    check_speech(telemetry.spans(), 3)


async def test_async_speech(options, telemetry):
    """The same through the async client."""
    client = elevenlabs.AsyncElevenLabs(**options)
    assert [part async for part in client.text_to_speech.convert(**SPEECH)]
    check_speech(telemetry.spans(), 1)


async def test_transcription(options, telemetry):
    """The transcript is recorded, and its cost follows the audio length."""
    request = {"model_id": "priced-audio", "file": b"audio"}
    elevenlabs.ElevenLabs(**options).speech_to_text.convert(**request)
    await elevenlabs.AsyncElevenLabs(**options).speech_to_text.convert(**request)
    spans = telemetry.spans()
    assert len(spans) == 2
    for span in spans:
        assert span.attributes["gen_ai.response.id"] == "t1"
        assert "hello" in str(span.attributes["gen_ai.output.messages"])
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)


def test_other_audio(options, telemetry):
    """Sound effects and voice changing get a span too, also without a model."""
    client = elevenlabs.ElevenLabs(**options)
    assert b"".join(client.text_to_sound_effects.convert(text="rain"))
    assert b"".join(client.speech_to_speech.convert("v1", audio=b"audio"))
    effects, _ = telemetry.spans()
    assert "rain" in str(effects.attributes["gen_ai.input.messages"])
    assert "gen_ai.request.model" not in effects.attributes


def test_error(options, telemetry, server):
    """A failed call is marked as an error and still raises."""
    server.reply = lambda path, body: 401
    with pytest.raises(elevenlabs.core.api_error.ApiError):
        list(elevenlabs.ElevenLabs(**options).text_to_speech.convert(**SPEECH))
    (span,) = telemetry.spans()
    assert "ApiError" in span.attributes["error.type"]
