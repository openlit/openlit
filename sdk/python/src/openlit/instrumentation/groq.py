"""Groq: chat, embeddings and audio."""

from openlit._chat import (
    ChatStream,
    finish_embeddings,
    read_response,
    start_chat,
    start_embeddings,
)
from openlit._integration import Integration, Patch
from openlit._media import finish_transcription, start_speech, start_transcription

_CHAT = "groq.resources.chat.completions"
_AUDIO = "groq.resources.audio"


class GroqInstrumentor(Integration):
    """Records Groq chat, embeddings, speech, transcription and translation."""

    name = "groq"
    requires = ("groq >= 0.5.0",)
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch(
                _CHAT,
                f"{kind}Completions.create",
                start_chat("groq"),
                read_response,
                ChatStream,
            ),
            Patch(
                "groq.resources.embeddings",
                f"{kind}Embeddings.create",
                start_embeddings("groq"),
                finish_embeddings,
            ),
            Patch(f"{_AUDIO}.speech", f"{kind}Speech.create", start_speech("groq")),
            Patch(
                f"{_AUDIO}.transcriptions",
                f"{kind}Transcriptions.create",
                start_transcription("groq"),
                finish_transcription,
            ),
            Patch(
                f"{_AUDIO}.translations",
                f"{kind}Translations.create",
                start_transcription("groq"),
                finish_transcription,
            ),
        )
    ]
