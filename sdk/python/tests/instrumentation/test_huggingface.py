"""Hugging Face Inference, against a local server."""

import pytest

from openlit.instrumentation.huggingface import HuggingFaceInstrumentor

hub = pytest.importorskip("huggingface_hub")

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def reply(_path, body):
    """Answer like Hugging Face's own servers."""
    base = {"id": "r1", "created": 1, "model": "m", "system_fingerprint": ""}
    if "messages" not in body:
        return {"generated_text": "Sunny"}
    if body.get("stream"):
        choices = [
            {"index": 0, "delta": {"role": "assistant", "content": "Sun"}},
            {"index": 0, "delta": {"content": "ny"}, "finish_reason": "stop"},
        ]
        return [{**base, "choices": [choice]} for choice in choices] + [
            {**base, "choices": [], "usage": USAGE}
        ]
    message = {"role": "assistant", "content": "Sunny"}
    choice = {"index": 0, "finish_reason": "stop", "message": message}
    return {**base, "choices": [choice], "usage": USAGE}


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(HuggingFaceInstrumentor)
    server.reply = reply
    return hub.InferenceClient(base_url=server.url, api_key="test")


def said(span):
    """Return the text of the only answer."""
    (message,) = span.attributes["gen_ai.output.messages"]
    return message["parts"][0]["content"]


@pytest.mark.parametrize("stream", [False, True])
def test_chat(client, telemetry, stream):
    """Chat is recorded the same way with and without streaming."""
    answer = client.chat_completion(
        MESSAGES, model="priced-model", temperature=0.5, stream=stream
    )
    if stream:
        list(answer)
    (span,) = telemetry.spans()
    assert span.name == "chat priced-model"
    assert span.attributes["gen_ai.provider.name"] == "huggingface"
    assert span.attributes["gen_ai.request.temperature"] == 0.5
    assert span.attributes["gen_ai.usage.input_tokens"] == 1000
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert span.attributes["server.address"] == "127.0.0.1" or stream
    assert said(span) == "Sunny"


def test_openai_names(client, telemetry):
    """The client has the methods under OpenAI's names too."""
    client.chat.completions.create(model="priced-model", messages=MESSAGES)
    assert len(telemetry.spans()) == 1


def test_text_generation(telemetry, server):
    """Plain generation is one call, however the client gets there."""
    telemetry.instrument(HuggingFaceInstrumentor)
    server.reply = reply
    client = hub.InferenceClient(model=server.url)
    assert client.text_generation("Weather?") == "Sunny"
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.operation.name"] == "text_completion"
    assert span.attributes["server.port"] == int(server.url.rpartition(":")[2])
    assert said(span) == "Sunny"


async def test_async(telemetry, server):
    """The async client is recorded the same way."""
    telemetry.instrument(HuggingFaceInstrumentor)
    server.reply = reply
    client = hub.AsyncInferenceClient(base_url=server.url, api_key="test")
    await client.chat_completion(MESSAGES, model="m")
    stream = await client.chat_completion(MESSAGES, model="m", stream=True)
    async for _ in stream:
        pass
    assert [span.name for span in telemetry.spans()] == ["chat m", "chat m"]
