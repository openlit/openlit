"""DigitalOcean Gradient, against a local server."""

from importlib import import_module

import pytest

from openlit.instrumentation.gradient import GradientInstrumentor

gradient = pytest.importorskip("gradient")

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {
    "prompt_tokens": 1000,
    "completion_tokens": 100,
    "total_tokens": 1100,
    "cache_read_input_tokens": 900,
    "cache_created_input_tokens": 50,
}


def reply(path, body):
    """Answer like Gradient."""
    base = {"id": "r1", "created": 1, "model": "real-model"}
    if "retrieve" in path:
        found = [{"metadata": {"file": "a.md"}, "text_content": "Paris is warm"}]
        return {"results": found, "total_results": 1}
    if "images" in path:
        usage = {"input_tokens": 10, "output_tokens": 20, "total_tokens": 30}
        return {"created": 1, "data": [{"b64_json": "AA=="}], "usage": usage}
    if body.get("stream"):
        return [
            {**base, "choices": [{"index": 0, "delta": {"content": "Sun"}}]},
            {
                **base,
                "choices": [
                    {"index": 0, "delta": {"content": "ny"}, "finish_reason": "stop"}
                ],
                "usage": USAGE,
            },
        ]
    if "responses" in path:
        said = {"type": "output_text", "text": "Sunny"}
        return {
            **base,
            "status": "completed",
            "output": [{"type": "message", "role": "assistant", "content": [said]}],
            "usage": {
                "input_tokens": 1000,
                "output_tokens": 100,
                "input_tokens_details": {"cached_tokens": 5},
                "output_tokens_details": {"reasoning_tokens": 7},
            },
        }
    message = {"role": "assistant", "content": "Sunny"}
    choice = {"index": 0, "finish_reason": "stop", "message": message}
    return {**base, "choices": [choice], "usage": USAGE}


def connect(client, server):
    """Build a client for the local server."""
    return client(
        access_token="test",
        model_access_key="test",
        agent_access_key="test",
        agent_endpoint=server.url,
        base_url=server.url,
        max_retries=0,
    )


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(GradientInstrumentor)
    server.reply = reply
    return connect(gradient.Gradient, server)


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(GradientInstrumentor)
    for patch in instance.patches:
        import_module(patch.module)
    assert len(instance._patched) == len(instance.patches)


@pytest.mark.parametrize("stream", [False, True])
def test_chat(client, telemetry, server, stream):
    """Cached tokens are part of the input, and also listed."""
    result = client.chat.completions.create(
        model="priced-model", messages=MESSAGES, stream=stream
    )
    if stream:
        assert len(list(result)) == 2
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "digitalocean"
    assert attributes["server.port"] == int(server.url.rpartition(":")[2])
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 900
    assert "gen_ai.usage.cost" in attributes
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"


@pytest.mark.parametrize("stream", [False, True])
def test_agent(client, telemetry, stream):
    """A hosted agent is recorded as an agent, not a model."""
    result = client.agents.chat.completions.create(
        model="m", messages=MESSAGES, stream=stream
    )
    if stream:
        assert len(list(result)) == 2
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.operation.name"] == "invoke_agent"
    assert span.attributes["gen_ai.usage.output_tokens"] == 100
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == "Sunny"


@pytest.mark.parametrize("stream", [False, True])
def test_responses(client, telemetry, stream):
    """Responses are recorded, though their streams use chat chunks."""
    result = client.responses.create(
        model="priced-model", input="Hi", instructions="Be brief", stream=stream
    )
    if stream:
        assert len(list(result)) == 2
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "Hi"
    assert attributes["gen_ai.system_instructions"][0]["content"] == "Be brief"
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"
    assert attributes["gen_ai.usage.output_tokens"] == 100
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)


def test_image_and_retrieval(client, telemetry):
    """Images record their tokens, retrievals what was found."""
    client.images.generate(model="m", prompt="cat")
    client.retrieve.documents(knowledge_base_id="kb1", num_results=3, query="Paris")
    image, retrieval = telemetry.spans()
    assert image.attributes["gen_ai.usage.output_tokens"] == 20
    assert retrieval.name == "retrieval kb1"
    assert retrieval.attributes["gen_ai.retrieval.top_k"] == 3
    (document,) = retrieval.attributes["gen_ai.retrieval.documents"]
    assert document["content"] == "Paris is warm"


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(gradient.InternalServerError):
        client.chat.completions.create(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert "InternalServerError" in span.attributes["error.type"]


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(GradientInstrumentor)
    server.reply = reply
    client = connect(gradient.AsyncGradient, server)
    await client.chat.completions.create(model="m", messages=MESSAGES)
    stream = await client.chat.completions.create(
        model="m", messages=MESSAGES, stream=True
    )
    assert len([chunk async for chunk in stream]) == 2
    await client.responses.create(model="m", input="Hi")
    assert [span.name for span in telemetry.spans()] == ["chat m"] * 3
