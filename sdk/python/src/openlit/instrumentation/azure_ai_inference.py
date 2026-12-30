"""Azure AI Inference: chat and embeddings."""

from collections.abc import Mapping
from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiProviderNameValues,
)

from openlit._chat import (
    ChatStream,
    finish_embeddings,
    get,
    read_response,
    server,
    start_chat,
    start_embeddings,
)
from openlit._integration import Call, Integration, Patch

_PROVIDER = GenAiProviderNameValues.AZURE_AI_INFERENCE.value


def _server(client: Any) -> dict[str, Any]:
    return server(get(client, "_config", "endpoint"))


def _read_params(call: Call) -> Call:
    """Merge in a request passed as one ``body``, and the client's own model."""
    params = dict(call.params)
    if isinstance(body := params.get("body"), Mapping):
        params.update(body)
    params["model"] = params.get("model") or get(call.instance, "_model")
    call.params = params
    return call


def _start_chat(call: Call) -> Any:
    return start_chat(_PROVIDER, find_server=_server)(_read_params(call))


def _start_embeddings(call: Call) -> Any:
    return start_embeddings(_PROVIDER, _server)(_read_params(call))


class AzureAIInferenceInstrumentor(Integration):
    """Records Azure AI Inference chat, text embeddings and image embeddings.

    The library has its own tracing, which apps turn on themselves. It follows
    conventions that have since been replaced, so it is left off.
    """

    name = "azure-ai-inference"
    requires = ("azure-ai-inference >= 1.0.0b4",)
    lazy = True
    patches = [
        patch
        for module in ("azure.ai.inference", "azure.ai.inference.aio")
        for patch in (
            Patch(
                module,
                "ChatCompletionsClient.complete",
                _start_chat,
                read_response,
                ChatStream,
            ),
            Patch(
                module, "EmbeddingsClient.embed", _start_embeddings, finish_embeddings
            ),
            Patch(
                module,
                "ImageEmbeddingsClient.embed",
                _start_embeddings,
                finish_embeddings,
            ),
        )
    ]
