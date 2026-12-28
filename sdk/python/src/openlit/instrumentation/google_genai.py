"""Google Gen AI images and video, which the upstream instrumentation leaves out."""

from typing import Any

from opentelemetry.semconv._incubating.attributes.gen_ai_attributes import (
    GenAiOutputTypeValues,
    GenAiProviderNameValues,
)

from openlit._chat import get, number, server, text
from openlit._integration import Call, Integration, Patch
from openlit._media import set_cost, start_media
from openlit._pricing import pricing


def _start(call: Call, output_type: str) -> Any:
    params, client = call.params, get(call.instance, "_api_client")
    providers = GenAiProviderNameValues
    provider = providers.GCP_VERTEX_AI if get(client, "vertexai") else None
    prompt = params.get("prompt") or get(params.get("source"), "prompt")
    return start_media(
        call,
        (provider or providers.GCP_GEMINI).value,
        output_type,
        model=(text(params.get("model")) or "").rpartition("models/")[2],
        prompt=prompt,
        find_server=lambda _: server(get(client, "_http_options", "base_url")),
    )


def _start_image(call: Call) -> Any:
    invocation = _start(call, GenAiOutputTypeValues.IMAGE.value)
    count = number(get(call.params.get("config"), "number_of_images")) or 1
    cost = pricing.image(invocation.request_model, "1024x1024", "standard", count)
    set_cost(invocation, cost)
    return invocation


def _start_video(call: Call) -> Any:
    invocation = _start(call, "video")
    seconds = number(get(call.params.get("config"), "duration_seconds"))
    if seconds:
        set_cost(invocation, pricing.video(invocation.request_model, seconds))
    return invocation


class GoogleGenAIExtrasInstrumentor(Integration):
    """Records images and video, on Gemini and on Vertex AI."""

    name = "google-genai"
    requires = ("google-genai >= 1.0.0",)
    patches = [
        Patch("google.genai.models", f"{kind}Models.{method}", start)
        for kind in ("", "Async")
        for method, start in (
            ("generate_images", _start_image),
            ("edit_image", _start_image),
            ("generate_videos", _start_video),
        )
    ]
