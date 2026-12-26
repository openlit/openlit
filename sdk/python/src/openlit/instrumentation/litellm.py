"""LiteLLM: chat, responses, embeddings, images and audio."""

import sys
from collections.abc import Callable, Mapping
from dataclasses import replace
from typing import Any

from opentelemetry.context import get_value
from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOperationNameValues,
    GenAiProviderNameValues,
)
from opentelemetry.util.genai.invocation import CLIENT_INFERENCE_CONTEXT_KEY

from openlit._chat import (
    ChatStream,
    finish_embeddings,
    get,
    note_hour_cache,
    number,
    read_request,
    read_response,
    server,
    start_embeddings,
    text,
)
from openlit._integration import Call, Integration, Patch
from openlit._media import (
    finish_transcription,
    start_image,
    start_speech,
    start_transcription,
)
from openlit._responses import ResponsesStream, finish_responses, start_responses
from openlit._semconv import GEN_AI_RESPONSE_CACHED

_Operation = GenAiOperationNameValues
_Provider = GenAiProviderNameValues

# LiteLLM's names for providers the conventions call something else.
_PROVIDERS = {
    "anthropic_text": _Provider.ANTHROPIC,
    "azure": _Provider.AZURE_AI_OPENAI,
    "azure_ai": _Provider.AZURE_AI_INFERENCE,
    "azure_text": _Provider.AZURE_AI_OPENAI,
    "bedrock": _Provider.AWS_BEDROCK,
    "bedrock_converse": _Provider.AWS_BEDROCK,
    "cohere_chat": _Provider.COHERE,
    "gemini": _Provider.GCP_GEMINI,
    "text-completion-openai": _Provider.OPENAI,
    "vertex_ai": _Provider.GCP_VERTEX_AI,
    "vertex_ai_beta": _Provider.GCP_VERTEX_AI,
    "watsonx": _Provider.IBM_WATSONX_AI,
    "watsonx_text": _Provider.IBM_WATSONX_AI,
    "xai": _Provider.X_AI,
}


def _arguments(call: Call) -> Mapping[str, Any]:
    """Name every argument, also for ``aembedding(*args)`` and its like."""
    if not call.params.get("args"):
        return call.params
    name = call.wrapped.__name__.removeprefix("a")
    return replace(call, wrapped=getattr(sys.modules["litellm"], name)).params


def _resolve(params: Mapping[str, Any]) -> tuple[str | None, str]:
    """Ask LiteLLM which model and provider a call will reach."""
    model = text(params.get("model"))
    provider = text(params.get("custom_llm_provider"))
    if model is None:
        return None, _provider_name(provider)
    try:
        # pylint: disable=import-outside-toplevel
        import litellm
        from litellm.litellm_core_utils.get_llm_provider_logic import (
            resolve_model_and_provider_for_metadata,
        )

        model = (litellm.model_alias_map or {}).get(model, model)
        model, provider = resolve_model_and_provider_for_metadata(
            model, provider, params.get("api_base") or params.get("base_url")
        )
    except Exception:  # pylint: disable=broad-except
        prefix, _, name = model.partition("/")
        if provider is None:
            model, provider = (name, prefix) if name else (model, _guess(model))
    return model, _provider_name(provider)


def _guess(model: str) -> str | None:
    """Ask an older LiteLLM who has a model, by its name alone."""
    try:
        import litellm  # pylint: disable=import-outside-toplevel

        return litellm.get_llm_provider(model)[1]
    except Exception:  # pylint: disable=broad-except
        return None


def _provider_name(provider: str | None) -> str:
    known = _PROVIDERS.get(provider or "")
    return known.value if known else provider or "litellm"


def _start_with(build: Callable[..., Callable[[Call], Any]]) -> Callable[[Call], Any]:
    """Pick the provider per call, for a ``start`` built by the shared modules."""

    def start(call: Call) -> Any:
        params = _arguments(call)
        # ``acompletion`` runs ``completion`` underneath. The outer call has it.
        inner = params.get("acompletion") or params.get("aresponses")
        if inner and get_value(CLIENT_INFERENCE_CONTEXT_KEY):
            return None
        model, provider = _resolve(params)
        address = server(params.get("api_base") or params.get("base_url"))
        call.params = {**params, "model": model}
        return build(provider, find_server=lambda _instance: address)(call)

    return start


def _build_chat(provider: str, find_server: Callable[[Any], dict[str, Any]]):
    def start(call: Call) -> Any:
        params = call.params
        operation = (
            _Operation.TEXT_COMPLETION
            if params.get("text_completion")
            else _Operation.CHAT
        )
        invocation = call.handler.inference(
            provider,
            request_model=params["model"],
            operation_name=operation.value,
            _attach_to_context=False,
            **find_server(None),
        )
        read_request(invocation, call)
        return invocation

    return start


def _read_cached(invocation: Any, response: Any) -> None:
    """Mark an answer from LiteLLM's own cache, which used no tokens."""
    if get(response, "_hidden_params", "cache_hit") is not True:
        return
    invocation.attributes[GEN_AI_RESPONSE_CACHED] = True
    invocation.metric_attributes[GEN_AI_RESPONSE_CACHED] = True
    for name in ("input", "output", "cache_read_input", "cache_write_input"):
        if hasattr(invocation, f"{name}_tokens"):
            setattr(invocation, f"{name}_tokens", None)
    if hasattr(invocation, "thinking_tokens"):
        invocation.thinking_tokens = None


def _finish_chat(invocation: Any, response: Any, call: Call) -> None:
    read_response(invocation, response, call)
    _read_cache_writes(invocation, get(response, "usage"))
    _read_cached(invocation, response)


def _finish_responses(invocation: Any, response: Any, call: Call) -> None:
    finish_responses(invocation, response, call)
    _read_cached(invocation, response)


def _finish_embeddings(invocation: Any, response: Any, call: Call) -> None:
    finish_embeddings(invocation, response, call)
    _read_cached(invocation, response)


def _read_cache_writes(invocation: Any, usage: Any) -> None:
    invocation.cache_write_input_tokens = number(
        get(usage, "prompt_tokens_details", "cache_creation_tokens")
        or get(usage, "cache_creation_input_tokens")
    )
    note_hour_cache(invocation, usage)


class _Stream(ChatStream):
    """Reads the usage LiteLLM hides from apps that did not ask to see it."""

    def __init__(self, call: Call) -> None:
        super().__init__(call)
        self._source = call.stream

    def finish(self, invocation: Any) -> None:
        reported = [c for c in get(self._source, "chunks") or () if get(c, "usage")]
        if reported:
            # pylint: disable-next=import-outside-toplevel
            from litellm.litellm_core_utils.streaming_handler import (
                calculate_total_usage,
            )

            self._usage = calculate_total_usage(chunks=reported)
        super().finish(invocation)
        _read_cache_writes(invocation, self._usage)
        _read_cached(invocation, self._source)


_chat = _start_with(_build_chat)
_responses = _start_with(start_responses)
_embedding = _start_with(start_embeddings)
_image = _start_with(start_image)
_speech = _start_with(start_speech)
_transcription = _start_with(start_transcription)


class LiteLLMInstrumentor(Integration):
    """Records LiteLLM chat, responses, embeddings, images, speech and transcription."""

    name = "litellm"
    requires = ("litellm >= 1.52.6",)
    patches = [
        *(
            patch
            # The package re-exports these, and apps import them from both places.
            for module in ("litellm", "litellm.main")
            for kind in ("", "a")
            for patch in (
                Patch(module, f"{kind}completion", _chat, _finish_chat, _Stream),
                Patch(module, f"{kind}embedding", _embedding, _finish_embeddings),
            )
        ),
        *(
            patch
            for kind in ("", "a")
            for patch in (
                Patch(
                    "litellm",
                    f"{kind}responses",
                    _responses,
                    _finish_responses,
                    ResponsesStream,
                ),
                Patch("litellm", f"{kind}image_generation", _image),
                Patch("litellm", f"{kind}speech", _speech),
                Patch(
                    "litellm",
                    f"{kind}transcription",
                    _transcription,
                    finish_transcription,
                ),
            )
        ),
    ]
