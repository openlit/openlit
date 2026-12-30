"""Sarvam chat, translation and speech, against a local server."""

import pytest

from openlit.instrumentation.sarvam import SarvamInstrumentor

sarvamai = pytest.importorskip("sarvamai")
SarvamAIEnvironment = pytest.importorskip("sarvamai.environment").SarvamAIEnvironment

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def reply(path, body):
    """Answer like Sarvam."""
    if "chat" in path and body.get("stream"):
        base = {
            "id": "c1",
            "object": "chat.completion.chunk",
            "created": 1,
            "model": "priced-model",
        }
        return [
            {
                **base,
                "choices": [
                    {
                        "index": 0,
                        "delta": {"role": "assistant", "content": "Sun"},
                        "finish_reason": None,
                    }
                ],
            },
            {
                **base,
                "choices": [
                    {"index": 0, "delta": {"content": "ny"}, "finish_reason": "stop"}
                ],
                "usage": USAGE,
            },
        ]
    if "chat" in path:
        message = {"role": "assistant", "content": "Sunny"}
        return {
            "id": "c1",
            "object": "chat.completion",
            "created": 1,
            "model": "priced-model",
            "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
            "usage": USAGE,
        }
    if "translit" in path or path.endswith("translate") and "speech" not in path:
        return {
            "request_id": "r1",
            "translated_text": "namaste",
            "transliterated_text": "namaste",
            "source_language_code": "en-IN",
        }
    if "text-to-speech" in path:
        return {"request_id": "r1", "audios": ["YQ=="]}
    return {"request_id": "r1", "transcript": "hello"}


@pytest.fixture(name="options")
def fixture_options(telemetry, server):
    """Instrument Sarvam and aim it at the server."""
    instance = telemetry.instrument(SarvamInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    server.reply = reply
    environment = SarvamAIEnvironment(
        base=server.url, creative=server.url, production=server.url
    )
    return {"api_subscription_key": "secret", "environment": environment}


def check_chat(telemetry):
    """Check the one span a chat makes."""
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "sarvam"
    assert attributes["server.address"] == "127.0.0.1"
    assert attributes["gen_ai.response.id"] == "c1"
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.output_tokens"] == 100
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert "Paris" in str(attributes["gen_ai.input.messages"])
    assert "Sunny" in str(attributes["gen_ai.output.messages"])
    assert "secret" not in str(attributes)


@pytest.mark.parametrize("stream", [False, True])
def test_chat(options, telemetry, stream):
    """A chat, whole or streamed."""
    client = sarvamai.SarvamAI(**options)
    result = client.chat.completions(
        model="priced-model", messages=MESSAGES, stream=stream
    )
    if stream:
        assert len(list(result)) == 2
    check_chat(telemetry)


@pytest.mark.parametrize("stream", [False, True])
async def test_async_chat(options, telemetry, stream):
    """The same through the async client."""
    client = sarvamai.AsyncSarvamAI(**options)
    result = await client.chat.completions_v2(
        model="priced-model", messages=MESSAGES, stream=stream
    )
    if stream:
        assert len([chunk async for chunk in result]) == 2
    check_chat(telemetry)


async def test_text_and_speech(options, telemetry):
    """Translation, speech and transcription get one span each."""
    client = sarvamai.SarvamAI(**options)
    languages = {"source_language_code": "en-IN", "target_language_code": "hi-IN"}
    client.text.translate(input="hello", model="mayura:v1", **languages)
    client.text.transliterate(input="hello", **languages)
    speech = {"text": "a" * 500, "model": "priced-audio"}
    client.text_to_speech.convert(language_code="hi-IN", **speech)
    stream = client.text_to_speech.convert_stream(language_code="hi-IN", **speech)
    assert b"".join(stream)
    async_client = sarvamai.AsyncSarvamAI(**options)
    await async_client.speech_to_text.transcribe(file=b"audio", model="saaras:v3")
    client.speech_to_text.translate(file=b"audio")

    spans = telemetry.spans()
    assert len(spans) == 6
    translated, _, *spoken, heard, _ = spans
    assert translated.attributes["gen_ai.request.model"] == "mayura:v1"
    assert translated.attributes["gen_ai.response.id"] == "r1"
    assert "namaste" in str(translated.attributes["gen_ai.output.messages"])
    for span in spoken:
        assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.5)
        assert span.attributes["gen_ai.output.type"] == "speech"
    assert "hello" in str(heard.attributes["gen_ai.output.messages"])
    assert "gen_ai.usage.input_tokens" not in heard.attributes


def test_error(options, telemetry, server):
    """A failed call is marked as an error and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(sarvamai.core.api_error.ApiError):
        sarvamai.SarvamAI(**options).chat.completions(
            model="priced-model", messages=MESSAGES
        )
    (span,) = telemetry.spans()
    assert "BadRequest" in span.attributes["error.type"]
