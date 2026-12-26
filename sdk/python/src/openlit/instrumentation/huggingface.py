"""Hugging Face Inference: chat, text generation, embeddings, images and speech."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
    GenAiOutputTypeValues,
)

from openlit._chat import (
    ChatStream,
    get,
    read_response,
    server,
    start_chat,
    start_embeddings,
    text,
)
from openlit._integration import Call, Integration, Patch, outermost
from openlit._media import finish_transcription, start_media

_PROVIDER = "huggingface"


def _server(client: Any) -> dict[str, Any]:
    return server(_endpoint(get(client, "model")) or "https://router.huggingface.co")


def _endpoint(model: Any) -> str | None:
    """Return the address of an endpoint, which the client takes as a model."""
    model = text(model)
    return model if model and model.startswith("http") else None


def _read_params(call: Call) -> Call:
    params = dict(call.params)
    model = text(params.get("model")) or text(get(call.instance, "model"))
    params["model"] = None if _endpoint(model) else model
    params["max_tokens"] = params.get("max_tokens") or params.get("max_new_tokens")
    call.params = params
    return call


_chat = start_chat(_PROVIDER, find_server=_server)
_generation = start_chat(
    _PROVIDER,
    find_server=_server,
    operation=GenAiOperationNameValues.TEXT_COMPLETION.value,
)
_embeddings = start_embeddings(_PROVIDER, _server)


def _start_chat(call: Call) -> Any:
    return _chat(_read_params(call))


def _start_generation(call: Call) -> Any:
    return _generation(_read_params(call))


def _start_embeddings(call: Call) -> Any:
    return _embeddings(_read_params(call))


def _start_media(output_type: GenAiOutputTypeValues, prompt: str = ""):
    """Hugging Face charges for time on its machines, so these have no price."""

    def start(call: Call) -> Any:
        params = _read_params(call).params
        return start_media(
            call,
            _PROVIDER,
            output_type,
            prompt=params.get(prompt),
            find_server=_server,
        )

    return start


def _as_completion(answer: Any, said: Any) -> dict[str, Any]:
    """Give generated text, which comes with or without details, the usual shape."""
    details = get(answer, "details")
    reason = text(get(details, "finish_reason"))
    usage = {
        "prompt_tokens": len(get(details, "prefill") or ()) or None,
        "completion_tokens": get(details, "generated_tokens"),
    }
    return {
        "usage": usage if details else None,
        "choices": [
            {
                "text": said,
                "finish_reason": "stop" if reason == "eos_token" else reason,
            }
        ],
    }


def _finish_generation(invocation: Any, answer: Any, call: Call) -> None:
    said = answer if isinstance(answer, str) else get(answer, "generated_text")
    read_response(invocation, _as_completion(answer, said), call)


class _GenerationStream(ChatStream):
    def add(self, chunk: Any) -> None:
        said = chunk
        if not isinstance(chunk, str):
            special = get(chunk, "token", "special")
            said = None if special else get(chunk, "token", "text")
        super().add(_as_completion(chunk, said))


class HuggingFaceInstrumentor(Integration):
    """Records the inference clients of ``huggingface_hub``."""

    name = "huggingface"
    requires = ("huggingface-hub >= 0.28.0",)
    lazy = True
    patches = [
        Patch(module, f"{client}.{method}", *hooks)
        for module, client in (
            ("huggingface_hub.inference._client", "InferenceClient"),
            (
                "huggingface_hub.inference._generated._async_client",
                "AsyncInferenceClient",
            ),
        )
        for method, hooks in (
            ("chat_completion", (_start_chat, read_response, ChatStream)),
            (
                "text_generation",
                # It calls itself again without the settings a server refuses.
                (outermost(_start_generation), _finish_generation, _GenerationStream),
            ),
            ("feature_extraction", (_start_embeddings,)),
            (
                "text_to_image",
                (_start_media(GenAiOutputTypeValues.IMAGE, "prompt"),),
            ),
            (
                "text_to_speech",
                (_start_media(GenAiOutputTypeValues.SPEECH, "text"),),
            ),
            (
                "automatic_speech_recognition",
                (_start_media(GenAiOutputTypeValues.TEXT), finish_transcription),
            ),
        )
    ]
