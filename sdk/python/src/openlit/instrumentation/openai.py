"""OpenAI methods the upstream instrumentation leaves out.

Images, audio, video, moderation and vector store search. Chat, responses,
completions and embeddings come from ``opentelemetry-instrumentation-genai-openai``.
"""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiProviderNameValues,
)
from opentelemetry.util.genai.types import RetrievalDocument

from openlit._chat import client_server, get, input_messages, number, text
from openlit._integration import Call, Integration, Patch
from openlit._media import (
    finish_transcription,
    set_cost,
    set_text_output,
    set_tokens,
    start_image,
    start_media,
    start_speech,
    start_transcription,
)
from openlit._pricing import pricing


def _provider(instance: Any) -> str:
    azure = "Azure" in type(get(instance, "_client")).__name__
    providers = GenAiProviderNameValues
    return (providers.AZURE_AI_OPENAI if azure else providers.OPENAI).value


def _started_by(build):
    """Pick the provider per call: Azure and OpenAI share these classes."""
    starts: dict[str, Any] = {}

    def start(call: Call) -> Any:
        provider = _provider(call.instance)
        if provider not in starts:
            starts[provider] = build(provider)
        return starts[provider](call)

    return start


def _finish_image(invocation: Any, response: Any, _call: Call) -> None:
    set_tokens(invocation, response)


class _ImageStream:
    def __init__(self, _call: Call) -> None:
        self._done: Any = None

    def add(self, chunk: Any) -> None:
        """Keep the event of the whole image, which carries the usage."""
        if get(chunk, "usage"):
            self._done = chunk

    def finish(self, invocation: Any) -> None:
        """Record the usage."""
        invocation.response_model_name = text(get(self._done, "model"))
        set_tokens(invocation, self._done)


class _TranscriptStream:
    has_output = False

    def __init__(self, call: Call) -> None:
        self._call = call
        self._done: Any = None

    def add(self, chunk: Any) -> None:
        """Keep the last event, which carries the whole transcript."""
        self.has_output = bool(get(chunk, "delta"))
        if get(chunk, "type") == "transcript.text.done":
            self._done = chunk

    def finish(self, invocation: Any) -> None:
        """Record the transcript."""
        finish_transcription(invocation, self._done, self._call)


def _start_video(call: Call) -> Any:
    return start_media(
        call, _provider(call.instance), "video", prompt=call.params.get("prompt")
    )


def _finish_video(invocation: Any, video: Any, _call: Call) -> None:
    invocation.response_id = text(get(video, "id"))
    model = invocation.response_model_name = text(get(video, "model"))
    try:
        set_cost(invocation, pricing.video(model, float(get(video, "seconds"))))
    except (TypeError, ValueError):
        pass


def _start_moderation(call: Call) -> Any:
    invocation = call.handler.inference(
        _provider(call.instance),
        request_model=text(call.params.get("model")),
        operation_name="moderation",
        _attach_to_context=False,
        **client_server(call.instance),
    )
    if call.capture_content:
        invocation.input_messages = input_messages(call.params.get("input"))
    return invocation


def _finish_moderation(invocation: Any, response: Any, call: Call) -> None:
    invocation.response_id = text(get(response, "id"))
    invocation.response_model_name = text(get(response, "model"))
    results = get(response, "results") or ()
    flagged = any(get(result, "flagged") for result in results)
    set_text_output(invocation, "flagged" if flagged else "not flagged", call)


def _start_search(call: Call) -> Any:
    invocation = call.handler.retrieval(
        data_source_id=text(call.params.get("vector_store_id")),
        provider=_provider(call.instance),
        _attach_to_context=False,
        **client_server(call.instance),
    )
    invocation.top_k = number(call.params.get("max_num_results"))
    query = call.params.get("query")
    if call.capture_content and query is not None:
        invocation.query_text = query if isinstance(query, str) else "\n".join(query)
    return invocation


def _finish_search(invocation: Any, page: Any, call: Call) -> None:
    if call.capture_content:
        invocation.documents = [
            RetrievalDocument(id=get(item, "file_id"), score=get(item, "score"))
            for item in get(page, "data") or ()
        ]


_ROOT = "openai.resources"
_speech = _started_by(start_speech)
_transcription = _started_by(start_transcription)
_image = _started_by(start_image)


class OpenAIExtrasInstrumentor(Integration):
    """Records OpenAI images, audio, video, moderation and vector search."""

    name = "openai"
    requires = ("openai >= 1.92.0",)
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            *(
                Patch(
                    f"{_ROOT}.images",
                    f"{kind}Images.{method}",
                    _image,
                    _finish_image,
                    _ImageStream,
                )
                for method in ("generate", "edit")
            ),
            Patch(
                f"{_ROOT}.images",
                f"{kind}Images.create_variation",
                _image,
                _finish_image,
            ),
            Patch(f"{_ROOT}.audio.speech", f"{kind}Speech.create", _speech),
            Patch(
                f"{_ROOT}.audio.transcriptions",
                f"{kind}Transcriptions.create",
                _transcription,
                finish_transcription,
                _TranscriptStream,
            ),
            Patch(
                f"{_ROOT}.audio.translations",
                f"{kind}Translations.create",
                _transcription,
                finish_transcription,
            ),
            *(
                Patch(
                    f"{_ROOT}.videos",
                    f"{kind}Videos.{method}",
                    _start_video,
                    _finish_video,
                )
                for method in ("create", "edit", "extend", "remix")
            ),
            Patch(
                f"{_ROOT}.moderations",
                f"{kind}Moderations.create",
                _start_moderation,
                _finish_moderation,
            ),
            Patch(
                f"{_ROOT}.vector_stores.vector_stores",
                f"{kind}VectorStores.search",
                _start_search,
                _finish_search,
            ),
        )
    ]
