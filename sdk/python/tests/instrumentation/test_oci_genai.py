"""OCI chat and embeddings, with the real client against a local server."""

import pytest

from openlit.instrumentation.oci_genai import OCIGenAIInstrumentor

pytest.importorskip("oci")
inference = pytest.importorskip("oci.generative_ai_inference")
models = inference.models

signers = pytest.importorskip("oci.auth.signers")


class NoSigner(signers.SecurityTokenSigner):
    """Sends requests without signing them."""

    def __init__(self):
        """No key to load."""

    def __call__(self, request, **_kwargs):
        """Leave the request as it is."""
        return request


TOOL = {
    "type": "FUNCTION",
    "id": "t1",
    "name": "weather",
    "arguments": '{"cityName": "Paris"}',
}
USAGE = {
    "promptTokens": 1000,
    "completionTokens": 100,
    "totalTokens": 1100,
    "promptTokensDetails": {"cachedTokens": 400},
}


@pytest.fixture(name="client")
def fixture_client(telemetry, server):
    """A real OCI client that signs nothing and calls the server."""
    instance = telemetry.instrument(OCIGenAIInstrumentor)
    assert len(instance._patched) == len(list(instance.patches))
    return inference.GenerativeAiInferenceClient(
        config={},
        signer=NoSigner(),
        service_endpoint=server.url,
    )


def ask(client, request, model="priced-model"):
    """Send a chat request."""
    details = models.ChatDetails(
        compartment_id="c",
        serving_mode=models.OnDemandServingMode(model_id=model),
        chat_request=request,
    )
    return client.chat(details).data


def generic(**settings):
    """Build a request in the format most models use."""
    messages = [
        models.SystemMessage(content=[models.TextContent(text="Be brief")]),
        models.UserMessage(content=[models.TextContent(text="Weather in Paris?")]),
        models.ToolMessage(tool_call_id="t0", content=[models.TextContent(text="21C")]),
    ]
    return models.GenericChatRequest(
        messages=messages, max_tokens=50, stop=["END"], **settings
    )


def answer(**response):
    """Wrap a chat response the way OCI does."""
    return {"modelId": "priced-model", "modelVersion": "1", "chatResponse": response}


def test_generic_chat(client, telemetry, server):
    """Messages, tools and usage of the generic format."""
    message = {
        "role": "ASSISTANT",
        "content": [{"type": "TEXT", "text": "Sunny"}],
        "toolCalls": [TOOL],
    }
    server.reply = lambda path, body: answer(
        apiFormat="GENERIC",
        timeCreated="2026-01-01T00:00:00Z",
        choices=[{"index": 0, "message": message, "finishReason": "tool_calls"}],
        usage=USAGE,
    )
    ask(client, generic(temperature=0.5))
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "oracle_cloud.generative_ai"
    assert attributes["server.address"] == "127.0.0.1"
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert attributes["gen_ai.request.max_tokens"] == 50
    assert attributes["gen_ai.request.stop_sequences"] == ("END",)
    assert attributes["gen_ai.response.finish_reasons"] == ("tool_call",)
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 400
    assert attributes["gen_ai.usage.output_tokens"] == 100
    assert attributes["gen_ai.usage.cost"] > 0
    asked = attributes["gen_ai.input.messages"]
    assert [message["role"] for message in asked] == ["system", "user", "tool"]
    assert "21C" in str(asked)
    said = str(attributes["gen_ai.output.messages"])
    assert "Sunny" in said and "cityName" in said


def test_generic_stream(client, telemetry, server):
    """Events pass through untouched, and the span ends with them."""
    server.reply = lambda path, body: (
        [
            {
                "index": 0,
                "message": {
                    "role": "ASSISTANT",
                    "content": [{"type": "TEXT", "text": text}],
                },
            }
            for text in ("Sun", "ny")
        ]
        + [{"finishReason": "stop", "usage": USAGE}]
    )
    events = ask(client, generic(is_stream=True)).events()
    assert not telemetry.spans()
    assert len(list(events)) == 4
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000
    assert span.attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert "Sunny" in str(span.attributes["gen_ai.output.messages"])


@pytest.mark.parametrize("stream", [False, True])
def test_cohere_chat(client, telemetry, server, stream):
    """Cohere's first format keeps the new message apart from the history."""
    final = {
        "apiFormat": "COHERE",
        "text": "Sunny",
        "finishReason": "COMPLETE",
        "usage": USAGE,
    }
    pieces = [{"apiFormat": "COHERE", "text": text} for text in ("Sun", "ny")]
    server.reply = lambda path, body: [*pieces, final] if stream else answer(**final)
    request = models.CohereChatRequest(
        message="Weather in Paris?",
        chat_history=[models.CohereChatBotMessage(message="Hello")],
        preamble_override="Be brief",
        is_stream=stream,
    )
    data = ask(client, request)
    if stream:
        list(data.events())
    (span,) = telemetry.spans()
    asked = span.attributes["gen_ai.input.messages"]
    assert [message["role"] for message in asked] == ["system", "assistant", "user"]
    (said,) = span.attributes["gen_ai.output.messages"]
    assert "".join(part["content"] for part in said["parts"]) == "Sunny"
    assert span.attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert span.attributes["gen_ai.usage.output_tokens"] == 100


def test_cohere_v2_chat(client, telemetry, server):
    """Cohere's second format has one message instead of choices."""
    server.reply = lambda path, body: answer(
        apiFormat="COHEREV2",
        id="r1",
        message={"role": "ASSISTANT", "content": [{"type": "TEXT", "text": "Sunny"}]},
        finishReason="MAX_TOKENS",
        usage=USAGE,
    )
    content = [models.CohereTextContentV2(text="Weather in Paris?")]
    ask(
        client,
        models.CohereChatRequestV2(
            messages=[models.CohereUserMessageV2(content=content)]
        ),
    )
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.response.id"] == "r1"
    assert span.attributes["gen_ai.response.finish_reasons"] == ("length",)
    assert "Paris" in str(span.attributes["gen_ai.input.messages"])
    assert "Sunny" in str(span.attributes["gen_ai.output.messages"])


def test_embeddings(client, telemetry, server):
    """Embeddings record their tokens and cost."""
    server.reply = lambda path, body: {
        "id": "e1",
        "modelId": "priced-embedding",
        "embeddings": [[0.1]],
        "usage": {"promptTokens": 1000, "totalTokens": 1000},
    }
    client.embed_text(
        models.EmbedTextDetails(
            inputs=["a"],
            compartment_id="c",
            serving_mode=models.OnDemandServingMode(model_id="priced-embedding"),
            output_dimensions=256,
        )
    )
    (span,) = telemetry.spans()
    assert span.name == "embeddings priced-embedding"
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000
    assert span.attributes["gen_ai.embeddings.dimension.count"] == 256
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)


@pytest.mark.parametrize("stream", [False, True])
def test_error(client, telemetry, server, stream):
    """A failed call is marked as an error and still raises."""
    server.reply = lambda path, body: 400
    error = pytest.importorskip("oci.exceptions").ServiceError
    with pytest.raises(error):
        ask(client, generic(is_stream=stream))
    (span,) = telemetry.spans()
    assert "ServiceError" in span.attributes["error.type"]
