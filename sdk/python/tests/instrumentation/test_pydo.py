"""DigitalOcean pydo, against a local server."""

from importlib import import_module

import pytest

from openlit.instrumentation.pydo import PydoInstrumentor

pydo = pytest.importorskip("pydo")
from azure.core.pipeline.policies import SansIOHTTPPolicy

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}


def message_events():
    """Stream a message with text and a tool call."""

    def delta(index, **value):
        return {"type": "content_block_delta", "index": index, "delta": value}

    tool = {"type": "tool_use", "id": "t1", "name": "weather", "input": {}}
    usage = {"input_tokens": 100, "cache_read_input_tokens": 900, "output_tokens": 1}
    start = {"id": "r1", "model": "real-model", "usage": usage}
    return [
        {"type": "message_start", "message": start},
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "text", "text": ""},
        },
        delta(0, type="text_delta", text="Let me "),
        delta(0, type="text_delta", text="check"),
        {"type": "content_block_start", "index": 1, "content_block": tool},
        delta(1, type="input_json_delta", partial_json='{"city":'),
        delta(1, type="input_json_delta", partial_json='"Paris"}'),
        {
            "type": "message_delta",
            "delta": {"stop_reason": "tool_use"},
            "usage": {"output_tokens": 100},
        },
        {"type": "message_stop"},
    ]


def reply(path, body):
    """Answer like DigitalOcean."""
    base = {"id": "r1", "created": 1, "model": "real-model"}
    if "embeddings" in path:
        data = [{"index": 0, "embedding": [0.1]}]
        return {**base, "data": data, "usage": {"prompt_tokens": 1000}}
    if "images" in path:
        usage = {"input_tokens": 10, "output_tokens": 20}
        return {"data": [{"b64_json": "AA=="}], "usage": usage}
    if "messages" in path:
        if body.get("stream"):
            return message_events()
        return {
            **base,
            "content": [
                {"type": "text", "text": "Let me check"},
                {
                    "type": "tool_use",
                    "id": "t1",
                    "name": "weather",
                    "input": {"city": "Paris"},
                },
            ],
            "stop_reason": "tool_use",
            "usage": {
                "input_tokens": 100,
                "cache_read_input_tokens": 900,
                "output_tokens": 100,
            },
        }
    if "responses" in path:
        said = {"type": "output_text", "text": "Sunny"}
        response = {
            **base,
            "status": "completed",
            "output": [{"type": "message", "role": "assistant", "content": [said]}],
            "usage": {"input_tokens": 1000, "output_tokens": 100},
        }
        if body.get("stream"):
            return [{"type": "response.completed", "response": response}]
        return response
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
    message = {"role": "assistant", "content": "Sunny"}
    choice = {"index": 0, "finish_reason": "stop", "message": message}
    return {**base, "choices": [choice], "usage": USAGE}


def connect(client, server):
    """Build a client for the local server."""
    return client(
        token="test",
        inference_endpoint=server.url,
        agent_endpoint=server.url,
        # The default one refuses to send a token over plain HTTP.
        authentication_policy=SansIOHTTPPolicy(),
    )


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(PydoInstrumentor)
    server.reply = reply
    return connect(pydo.Client, server)


def test_every_target_exists(telemetry):
    """The installed version has each method, and both stream helpers."""
    instance = telemetry.instrument(PydoInstrumentor)
    for patch in instance.patches:
        import_module(patch.module)
    assert len(instance._patched) == len(instance.patches) + 2


@pytest.mark.parametrize("stream", [False, True])
def test_chat(client, telemetry, server, stream):
    """Plain and streamed calls record the same thing."""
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
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"


@pytest.mark.parametrize("stream", [False, True])
def test_messages(client, telemetry, stream):
    """Input tokens include the cached ones Anthropic counts apart."""
    result = client.messages.create(
        model="priced-model",
        messages=[
            *MESSAGES,
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "t0", "content": "21C"}
                ],
            },
        ],
        system="Be brief",
        max_tokens=9,
        stream=stream,
    )
    if stream:
        assert len(list(result)) == 9
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert attributes["gen_ai.usage.input_tokens"] == 1000
    assert attributes["gen_ai.usage.output_tokens"] == 100
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 900
    assert attributes["gen_ai.system_instructions"][0]["content"] == "Be brief"
    assert attributes["gen_ai.input.messages"][1]["parts"][0]["response"] == "21C"
    assert attributes["gen_ai.response.finish_reasons"] == ("tool_call",)
    said, tool = attributes["gen_ai.output.messages"][0]["parts"]
    assert said["content"] == "Let me check"
    assert (tool["id"], tool["arguments"]) == ("t1", {"city": "Paris"})


@pytest.mark.parametrize("stream", [False, True])
def test_responses(client, telemetry, stream):
    """The last event of a streamed response holds all of it."""
    result = client.responses.create(model="priced-model", input="Hi", stream=stream)
    if stream:
        assert len(list(result)) == 1
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    (message,) = span.attributes["gen_ai.output.messages"]
    assert message["parts"][0]["content"] == "Sunny"


def test_agent(client, telemetry):
    """A hosted agent is recorded as an agent, not a model."""
    client.agent.chat.completions.create(messages=MESSAGES)
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.operation.name"] == "invoke_agent"
    assert span.attributes["server.address"] == "127.0.0.1"


def test_embeddings_and_images(client, telemetry):
    """Both record the tokens they used."""
    client.embeddings.create(model="priced-embedding", input="a")
    client.images.generations.generate(model="m", prompt="cat")
    embedding, image = telemetry.spans()
    assert embedding.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert image.attributes["gen_ai.usage.output_tokens"] == 20


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(Exception, match="400|Bad Request"):
        client.chat.completions.create(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert not span.status.is_ok


async def test_async(telemetry, server):
    """Async calls and streams are recorded the same way."""
    telemetry.instrument(PydoInstrumentor)
    server.reply = reply
    aio = import_module("pydo.aio")
    async with connect(aio.Client, server) as client:
        await client.chat.completions.create(model="m", messages=MESSAGES)
        stream = await client.chat.completions.create(
            model="m", messages=MESSAGES, stream=True
        )
        assert len([chunk async for chunk in stream]) == 2
        await client.messages.create(model="m", messages=MESSAGES, max_tokens=9)
    assert [span.name for span in telemetry.spans()] == ["chat m"] * 3
