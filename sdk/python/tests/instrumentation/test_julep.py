"""Julep, against a local server."""

import json
from importlib import import_module

import httpx
import pytest

from openlit.instrumentation.julep import JulepInstrumentor

julep = pytest.importorskip("julep")

DATE = "2026-01-01T00:00:00Z"
USAGE = {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}
SESSION = "11111111-1111-1111-1111-111111111111"


def answer(**choice):
    """Build a chat response with one choice."""
    choices = [{"index": 0, "finish_reason": "stop", **choice}]
    return {"id": "r1", "created_at": DATE, "choices": choices, "usage": USAGE}


REPLY = answer(message={"role": "assistant", "content": "Hello"})


def events(items):
    """Answer with an event stream, which here ends without a "[DONE]"."""
    text = "".join(f"data: {json.dumps(item)}\n\n" for item in items)
    headers = {"content-type": "text/event-stream"}
    return httpx.Client(
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, text=text, headers=headers)
        )
    )


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(JulepInstrumentor)
    server.reply = lambda path, body: REPLY
    return julep.Client(api_key="secret", base_url=server.url, max_retries=0)


def chat(client, **options):
    """Send one message."""
    messages = [{"role": "user", "content": "Hi"}]
    return client.sessions.chat(SESSION, messages=messages, **options)


def test_chat(client, telemetry):
    """A chat is one agent run in the session's conversation."""
    chat(client, model="some-model")
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert attributes["gen_ai.operation.name"] == "invoke_agent"
    assert attributes["gen_ai.provider.name"] == "julep"
    assert attributes["gen_ai.conversation.id"] == SESSION
    assert attributes["gen_ai.request.model"] == "some-model"
    assert attributes["gen_ai.usage.input_tokens"] == 5
    assert attributes["gen_ai.usage.output_tokens"] == 2
    assert "Hi" in str(attributes["gen_ai.input.messages"])
    assert "Hello" in str(attributes["gen_ai.output.messages"])
    assert "secret" not in str(dict(attributes))


def test_chat_with_several_messages(client, telemetry, server):
    """A turn in which Julep ran tools holds all of its messages."""
    turn = [
        {"role": "assistant", "content": "Looking"},
        {"role": "assistant", "content": "Found"},
    ]
    server.reply = lambda path, body: answer(messages=turn)
    chat(client)
    output = str(telemetry.spans()[0].attributes["gen_ai.output.messages"])
    assert "Looking" in output
    assert "Found" in output


def test_stream(telemetry):
    """A stream's pieces are joined."""
    telemetry.instrument(JulepInstrumentor)
    chunks = [
        answer(delta={"role": "assistant", "content": text}) for text in ("Hel", "lo")
    ]
    stream = chat(julep.Client(api_key="test", http_client=events(chunks)), stream=True)
    assert not telemetry.spans()
    assert len(list(stream)) == 2
    (span,) = telemetry.spans()
    assert "Hello" in str(span.attributes["gen_ai.output.messages"])
    assert span.attributes["gen_ai.usage.output_tokens"] == 2


def test_task_run(client, telemetry, server):
    """Starting a task runs an agent in the background."""
    server.reply = lambda path, body: {"id": "e1", "status": "queued"}
    client.executions.create(SESSION, input={"topic": "tea"})
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.operation.name"] == "invoke_agent"
    assert "tea" in str(span.attributes["gen_ai.input.messages"])


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(julep.InternalServerError):
        chat(client)
    (span,) = telemetry.spans()
    assert "InternalServerError" in span.attributes["error.type"]


async def test_async(telemetry, server):
    """The async client is recorded the same way."""
    telemetry.instrument(JulepInstrumentor)
    server.reply = lambda path, body: REPLY
    client = julep.AsyncClient(api_key="test", base_url=server.url)
    await client.sessions.chat(SESSION, messages=[{"role": "user", "content": "Hi"}])
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.usage.input_tokens"] == 5


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    for module in {patch.module for patch in JulepInstrumentor.patches}:
        import_module(module)
    instance = telemetry.instrument(JulepInstrumentor)
    assert len(instance._patched) == len(instance.patches)
