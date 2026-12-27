"""Azure AI Inference chat and embeddings, against a local server."""

from importlib import import_module

import pytest

from openlit.instrumentation.azure_ai_inference import AzureAIInferenceInstrumentor

inference = pytest.importorskip("azure.ai.inference")
from azure.ai.inference.models import (
    ImageContentItem,
    ImageUrl,
    SystemMessage,
    TextContentItem,
    UserMessage,
)
from azure.core.credentials import AzureKeyCredential
from azure.core.exceptions import HttpResponseError

MESSAGES = [
    SystemMessage("Be brief"),
    UserMessage(
        [
            TextContentItem(text="Weather?"),
            ImageContentItem(image_url=ImageUrl(url="https://example.com/a.png")),
        ]
    ),
]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def reply(path, body):
    """Answer like Azure."""
    if "embeddings" in path:
        usage = {"prompt_tokens": 1000, "total_tokens": 1000}
        data = [{"index": 0, "embedding": [0.1]}]
        return {"id": "e1", "model": "real-model", "data": data, "usage": usage}
    base = {"id": "r1", "created": 1, "model": "real-model"}
    if not body.get("stream"):
        message = {"role": "assistant", "content": "Sunny"}
        choice = {"index": 0, "finish_reason": "stop", "message": message}
        return {**base, "choices": [choice], "usage": USAGE}

    def chunk(delta, finish=None):
        return {
            **base,
            "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
        }

    tool = {"id": "t1", "function": {"name": "weather", "arguments": "{}"}}
    return [
        chunk({"content": "Sun"}),
        chunk({"content": "ny"}),
        chunk({"tool_calls": [tool]}, "tool_calls"),
        {**base, "choices": [], "usage": USAGE},
    ]


def connect(client, server, **options):
    """Build a client for the local server."""
    return client(server.url, AzureKeyCredential("test"), retry_total=0, **options)


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(AzureAIInferenceInstrumentor)
    server.reply = reply
    return connect(inference.ChatCompletionsClient, server, model="priced-model")


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(AzureAIInferenceInstrumentor)
    import_module("azure.ai.inference.aio")
    assert len(instance._patched) == len(instance.patches)


def test_chat(client, telemetry):
    """The client's own model is used when a call names none."""
    client.complete(messages=MESSAGES, temperature=0.5)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "azure.ai.inference"
    assert attributes["gen_ai.response.model"] == "real-model"
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    system, user = attributes["gen_ai.input.messages"]
    assert system["role"] == "system"
    assert [part["type"] for part in user["parts"]] == ["text", "uri"]
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"


def test_request_as_one_body(client, telemetry):
    """The whole request can also be passed as a dict."""
    client.complete({"model": "other", "messages": [{"role": "user", "content": "Hi"}]})
    (span,) = telemetry.spans()
    assert span.name == "chat other"
    assert span.attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "Hi"


def test_stream(client, telemetry):
    """Text, tool calls and usage are collected from the chunks."""
    assert len(list(client.complete(messages=MESSAGES, stream=True))) == 4
    (span,) = telemetry.spans()
    (message,) = span.attributes["gen_ai.output.messages"]
    said, tool = message["parts"]
    assert (said["content"], tool["name"]) == ("Sunny", "weather")
    assert span.attributes["gen_ai.response.finish_reasons"] == ("tool_call",)
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)


def test_embeddings(telemetry, server):
    """Text and image embeddings are both recorded."""
    telemetry.instrument(AzureAIInferenceInstrumentor)
    server.reply = reply
    connect(inference.EmbeddingsClient, server).embed(
        input=["a"], model="priced-embedding", dimensions=8
    )
    connect(inference.ImageEmbeddingsClient, server).embed(
        input=[{"image": "data:image/png;base64,AA=="}], model="m"
    )
    first, second = telemetry.spans()
    assert first.name == "embeddings priced-embedding"
    assert first.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert first.attributes["gen_ai.embeddings.dimension.count"] == 8
    assert second.name == "embeddings m"


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(HttpResponseError):
        client.complete(messages=MESSAGES)
    (span,) = telemetry.spans()
    assert "HttpResponseError" in span.attributes["error.type"]


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    pytest.importorskip("aiohttp")
    aio = import_module("azure.ai.inference.aio")
    telemetry.instrument(AzureAIInferenceInstrumentor)
    server.reply = reply
    async with connect(aio.ChatCompletionsClient, server) as client:
        await client.complete(messages=MESSAGES, model="m")
        stream = await client.complete(messages=MESSAGES, model="m", stream=True)
        assert len([chunk async for chunk in stream]) == 4
    assert [span.name for span in telemetry.spans()] == ["chat m", "chat m"]
