"""DigitalOcean Gradient: chat, responses, agents, images and retrieval."""

from typing import Any

from openlit._chat import (
    ChatStream,
    get,
    number,
    read_response,
    server,
    start_chat,
    start_remote_agent,
    text,
)
from openlit._integration import Call, Integration, Patch
from openlit._media import start_image
from openlit._responses import (
    ResponsesStream,
    finish_responses,
    read_responses_usage,
    start_responses,
)

PROVIDER = "digitalocean"
_RESOURCES = "gradient.resources"


def _server(resource: Any, endpoint: str = "inference_endpoint") -> dict[str, Any]:
    client = get(resource, "_client")
    if get(client, "_base_url_overridden"):
        return server(get(client, "base_url"))
    return server(get(client, endpoint))


def _agent_server(resource: Any) -> dict[str, Any]:
    return _server(resource, "agent_endpoint")


def finish_image(invocation: Any, response: Any, _call: Call) -> None:
    """Record the tokens an image used."""
    read_responses_usage(invocation, get(response, "usage"))


def _start_retrieval(call: Call) -> Any:
    params = call.params
    base = "https://kbaas.do-ai.run"
    if get(call.instance, "_client", "_base_url_overridden"):
        base = get(call.instance, "_client", "base_url")
    invocation = call.handler.retrieval(
        data_source_id=text(params.get("knowledge_base_id")),
        provider=PROVIDER,
        _attach_to_context=False,
        **server(base),
    )
    invocation.top_k = number(params.get("num_results"))
    if call.capture_content:
        invocation.query_text = text(params.get("query"))
    return invocation


def _finish_retrieval(invocation: Any, response: Any, call: Call) -> None:
    if call.capture_content:
        invocation.documents = [
            {
                "content": get(result, "text_content"),
                "metadata": get(result, "metadata"),
            }
            for result in get(response, "results") or ()
        ]


class GradientInstrumentor(Integration):
    """Records DigitalOcean Gradient model, agent and knowledge base calls."""

    name = "gradient"
    requires = ("gradient >= 3.0.0",)
    lazy = True
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            Patch(
                f"{_RESOURCES}.chat.completions",
                f"{kind}CompletionsResource.create",
                start_chat(PROVIDER, find_server=_server),
                read_response,
                ChatStream,
            ),
            Patch(
                f"{_RESOURCES}.agents.chat.completions",
                f"{kind}CompletionsResource.create",
                start_remote_agent(PROVIDER, find_server=_agent_server),
                read_response,
                ChatStream,
            ),
            Patch(
                f"{_RESOURCES}.responses",
                f"{kind}ResponsesResource.create",
                start_responses(PROVIDER, _server),
                finish_responses,
                ResponsesStream,
            ),
            Patch(
                f"{_RESOURCES}.images",
                f"{kind}ImagesResource.generate",
                start_image(PROVIDER, find_server=_server),
                finish_image,
            ),
            Patch(
                f"{_RESOURCES}.retrieve",
                f"{kind}RetrieveResource.documents",
                _start_retrieval,
                _finish_retrieval,
            ),
        )
    ]
