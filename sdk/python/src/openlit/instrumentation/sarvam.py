"""Sarvam AI: chat, translation and speech."""

from collections.abc import Callable
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOutputTypeValues,
)

from openlit._chat import ChatStream, get, read_response, server, start_chat, text
from openlit._integration import Call, Integration, Patch
from openlit._media import (
    finish_transcription,
    set_text_output,
    start_media,
    start_speech,
    start_transcription,
)

_PROVIDER = "sarvam"


def _server(instance: Any) -> dict[str, Any]:
    client = get(instance, "_raw_client", "_client_wrapper")
    return server(client.get_environment().base) if client else {}


def _start_text(call: Call) -> Any:
    return start_media(
        call,
        _PROVIDER,
        GenAiOutputTypeValues.TEXT,
        prompt=call.params.get("input"),
        find_server=_server,
    )


def _finish_text(field: str) -> Callable[[Any, Any, Call], None]:
    def finish(invocation: Any, response: Any, call: Call) -> None:
        invocation.response_id = text(get(response, "request_id"))
        set_text_output(invocation, get(response, field), call)

    return finish


def _finish_transcript(invocation: Any, response: Any, call: Call) -> None:
    invocation.response_id = text(get(response, "request_id"))
    finish_transcription(invocation, {"text": get(response, "transcript")}, call)


_chat = start_chat(_PROVIDER, find_server=_server)
_speech = start_speech(_PROVIDER, text_param="text", find_server=_server)
_transcription = start_transcription(_PROVIDER, find_server=_server)


class SarvamInstrumentor(Integration):
    """Records Sarvam chat, translation, speech and transcription."""

    name = "sarvam"
    requires = ("sarvamai >= 0.1.29",)
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            *(
                Patch(
                    "sarvamai.chat.client",
                    f"{kind}ChatClient.{method}",
                    _chat,
                    read_response,
                    ChatStream,
                )
                for method in ("completions", "completions_v2")
            ),
            Patch(
                "sarvamai.text.client",
                f"{kind}TextClient.translate",
                _start_text,
                _finish_text("translated_text"),
            ),
            Patch(
                "sarvamai.text.client",
                f"{kind}TextClient.transliterate",
                _start_text,
                _finish_text("transliterated_text"),
            ),
            *(
                Patch(
                    "sarvamai.speech_to_text.client",
                    f"{kind}SpeechToTextClient.{method}",
                    _transcription,
                    _finish_transcript,
                )
                for method in ("transcribe", "translate")
            ),
            *(
                Patch(
                    "sarvamai.text_to_speech.client",
                    f"{kind}TextToSpeechClient.{method}",
                    _speech,
                )
                for method in ("convert", "convert_stream")
            ),
        )
    ]
