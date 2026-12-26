"""AssemblyAI: transcription, speech and the LLM gateway."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOutputTypeValues,
)
from opentelemetry.util.genai.types import Error

from openlit._chat import ChatStream, get, read_response, server, start_chat, text
from openlit._integration import Call, Integration, Patch
from openlit._media import finish_transcription, set_cost, start_media
from openlit._pricing import pricing

_PROVIDER = "assemblyai"


def _settings(instance: Any) -> Any:
    return get(instance, "_client", "settings")


def _config(call: Call) -> Any:
    return (
        call.params.get("config")
        or get(call.instance, "config")
        or get(call.instance, "_config")
    )


def _start_transcription(call: Call) -> Any:
    # Submitting without waiting returns no transcript to record.
    if call.params.get("poll") is False:
        return None
    config = _config(call)
    models = get(config, "speech_models") or ()
    return start_media(
        call,
        _PROVIDER,
        GenAiOutputTypeValues.TEXT,
        model=next(iter(models), None) or text(get(config, "speech_model")),
        find_server=lambda instance: server(get(_settings(instance), "base_url")),
    )


def _start_short_transcription(call: Call) -> Any:
    return start_media(
        call,
        _PROVIDER,
        GenAiOutputTypeValues.TEXT,
        model=text(get(_config(call), "model")),
        find_server=lambda instance: server(get(_settings(instance), "sync_base_url")),
    )


def _finish_transcription(invocation: Any, transcript: Any, call: Call) -> None:
    invocation.response_id = text(get(transcript, "id"))
    model = text(get(transcript, "speech_model_used"))
    invocation.response_model_name = model
    # A failed job is returned, not raised.
    if text(get(transcript, "status")) == "error":
        invocation.fail(Error(text(get(transcript, "error")), "transcript_error"))
        return
    _price(invocation, transcript, get(transcript, "audio_duration"), call)


def _finish_short_transcription(invocation: Any, transcript: Any, call: Call) -> None:
    milliseconds = get(transcript, "audio_duration_ms")
    seconds = None if milliseconds is None else milliseconds / 1000
    _price(invocation, transcript, seconds, call)


def _price(invocation: Any, transcript: Any, seconds: Any, call: Call) -> None:
    result = {"text": get(transcript, "text"), "duration": seconds}
    finish_transcription(invocation, result, call)
    if seconds is not None:
        cost = pricing.audio(invocation.response_model_name, seconds=seconds)
        set_cost(invocation, cost)


def _start_speech(call: Call) -> Any:
    prompt = call.params.get("text")
    model = text(get(_config(call), "model_id"))
    invocation = start_media(
        call,
        _PROVIDER,
        GenAiOutputTypeValues.SPEECH,
        model=model,
        prompt=prompt,
        find_server=lambda instance: server(get(_settings(instance), "tts_base_url")),
    )
    if isinstance(prompt, str):
        set_cost(invocation, pricing.audio(model, characters=len(prompt)))
    return invocation


_chat = start_chat(
    _PROVIDER,
    find_server=lambda instance: server(
        get(instance, "_gateway", "client", "settings", "llm_gateway_base_url")
    ),
)


def _finish_chat(invocation: Any, response: Any, call: Call) -> None:
    read_response(invocation, response, call)
    invocation.response_id = text(get(response, "request_id"))


class AssemblyAIInstrumentor(Integration):
    """Records AssemblyAI transcription, speech and gateway chat."""

    name = "assemblyai"
    requires = ("assemblyai >= 0.35.1",)
    patches = [
        # ``transcribe`` and ``transcribe_async`` both end up here.
        Patch(
            "assemblyai.transcriber",
            "_TranscriberImpl.transcribe",
            _start_transcription,
            _finish_transcription,
        ),
        Patch(
            "assemblyai.prerecorded.v2.async_client",
            "AsyncTranscriber.transcribe",
            _start_transcription,
            _finish_transcription,
        ),
        Patch(
            "assemblyai.sync.v1._base",
            "_SyncTranscriberImpl.transcribe",
            _start_short_transcription,
            _finish_short_transcription,
        ),
        Patch(
            "assemblyai.sync.v1.async_client",
            "AsyncSyncTranscriber.transcribe",
            _start_short_transcription,
            _finish_short_transcription,
        ),
        Patch("assemblyai.tts.v1.client", "TextToSpeech.synthesize", _start_speech),
        Patch(
            "assemblyai.tts.v1.async_client",
            "AsyncTextToSpeech.synthesize",
            _start_speech,
        ),
        Patch(
            "assemblyai.llm_gateway.v1.client",
            "CompletionsResource.create",
            _chat,
            _finish_chat,
            ChatStream,
        ),
        Patch(
            "assemblyai.llm_gateway.v1.async_client",
            "AsyncCompletionsResource.create",
            _chat,
            _finish_chat,
            ChatStream,
        ),
    ]
