"""Together AI: chat, text completions, embeddings, images and audio."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
    GenAiOutputTypeValues,
)

from openlit._chat import (
    ChatStream,
    finish_embeddings,
    number,
    read_response,
    start_chat,
    start_embeddings,
    text,
)
from openlit._integration import Call, Integration, Patch
from openlit._media import (
    finish_transcription,
    set_cost,
    start_media,
    start_speech,
    start_transcription,
)
from openlit._pricing import pricing

_PROVIDER = "together"
_RESOURCES = "together.resources"


def _start_image(call: Call) -> Any:
    params = call.params
    invocation = start_media(
        call, _PROVIDER, GenAiOutputTypeValues.IMAGE, prompt=params.get("prompt")
    )
    # Together charges by the megapixel.
    width = number(params.get("width")) or 1024
    height = number(params.get("height")) or 1024
    megapixels = width * height / 1_000_000 * (number(params.get("n")) or 1)
    model = text(params.get("model"))
    set_cost(invocation, pricing.image(model, "1000000", "standard", megapixels))
    return invocation


class TogetherInstrumentor(Integration):
    """Records Together AI chat, completions, embeddings, images and audio."""

    name = "together"
    requires = ("together >= 2.0.0",)
    lazy = True
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch(
                f"{_RESOURCES}.chat.completions",
                f"{kind}CompletionsResource.create",
                start_chat(_PROVIDER),
                read_response,
                ChatStream,
            ),
            Patch(
                f"{_RESOURCES}.completions",
                f"{kind}CompletionsResource.create",
                start_chat(
                    _PROVIDER, operation=GenAiOperationNameValues.TEXT_COMPLETION.value
                ),
                read_response,
                ChatStream,
            ),
            Patch(
                f"{_RESOURCES}.embeddings",
                f"{kind}EmbeddingsResource.create",
                start_embeddings(_PROVIDER),
                finish_embeddings,
            ),
            Patch(
                f"{_RESOURCES}.images", f"{kind}ImagesResource.generate", _start_image
            ),
            Patch(
                f"{_RESOURCES}.audio.speech",
                f"{kind}SpeechResource.create",
                start_speech(_PROVIDER),
            ),
            Patch(
                f"{_RESOURCES}.audio.transcriptions",
                f"{kind}TranscriptionsResource.create",
                start_transcription(_PROVIDER),
                finish_transcription,
            ),
            Patch(
                f"{_RESOURCES}.audio.translations",
                f"{kind}TranslationsResource.create",
                start_transcription(_PROVIDER),
                finish_transcription,
            ),
        )
    ]
