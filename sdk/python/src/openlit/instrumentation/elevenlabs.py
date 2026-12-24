"""ElevenLabs: speech, dialogue, sound effects, voice changing and transcription."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOutputTypeValues,
)

from openlit._chat import get, server, text
from openlit._integration import Call, Integration, Patch
from openlit._media import (
    finish_transcription,
    set_cost,
    start_media,
    start_speech,
)
from openlit._pricing import pricing

_PROVIDER = "elevenlabs"


def _server(instance: Any) -> dict[str, Any]:
    client = get(instance, "_raw_client", "_client_wrapper")
    return server(client.get_base_url()) if client else {}


def _start(call: Call, output_type: GenAiOutputTypeValues, prompt: Any = None) -> Any:
    return start_media(
        call,
        _PROVIDER,
        output_type,
        model=call.params.get("model_id"),
        prompt=prompt,
        find_server=_server,
    )


def _start_dialogue(call: Call) -> Any:
    lines = [get(line, "text") or "" for line in call.params.get("inputs") or ()]
    invocation = _start(call, GenAiOutputTypeValues.SPEECH, "\n".join(lines))
    characters = sum(map(len, lines))
    set_cost(invocation, pricing.audio(invocation.request_model, characters=characters))
    return invocation


def _start_voice_change(call: Call) -> Any:
    return _start(call, GenAiOutputTypeValues.SPEECH)


def _start_transcription(call: Call) -> Any:
    return _start(call, GenAiOutputTypeValues.TEXT)


def _finish_transcription(invocation: Any, response: Any, call: Call) -> None:
    invocation.response_id = text(get(response, "transcription_id"))
    transcript = {
        "text": get(response, "text"),
        "duration": get(response, "audio_duration_secs"),
    }
    finish_transcription(invocation, transcript, call)


_start_speech = start_speech(
    _PROVIDER, text_param="text", model_param="model_id", find_server=_server
)
_TIMED = ("convert", "convert_with_timestamps", "stream", "stream_with_timestamps")


class ElevenLabsInstrumentor(Integration):
    """Records ElevenLabs speech generation and transcription."""

    name = "elevenlabs"
    requires = ("elevenlabs >= 1.4.0",)
    patches = [
        Patch(f"elevenlabs.{module}.client", f"{kind}{client}.{method}", *hooks)
        for kind in ("", "Async")
        for module, client, methods, hooks in (
            ("text_to_speech", "TextToSpeechClient", _TIMED, (_start_speech,)),
            ("text_to_dialogue", "TextToDialogueClient", _TIMED, (_start_dialogue,)),
            (
                "text_to_sound_effects",
                "TextToSoundEffectsClient",
                ("convert",),
                (_start_speech,),
            ),
            (
                "speech_to_speech",
                "SpeechToSpeechClient",
                ("convert", "stream"),
                (_start_voice_change,),
            ),
            (
                "speech_to_text",
                "SpeechToTextClient",
                ("convert",),
                (_start_transcription, _finish_transcription),
            ),
        )
        for method in methods
    ]
