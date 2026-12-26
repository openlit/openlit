"""MultiOn, against a local server."""

import json

import httpx
import pytest

from openlit.instrumentation.multion import MultiOnInstrumentor

multion = pytest.importorskip("multion")

REPLY = {
    "message": "Booked",
    "status": "DONE",
    "url": "https://a.test",
    "screenshot": "",
    "session_id": "s1",
}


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
def _client(telemetry, server, monkeypatch):
    # With a key, the library reports to AgentOps.
    monkeypatch.delenv("AGENTOPS_API_KEY", raising=False)
    client_module = pytest.importorskip("multion.client")
    telemetry.instrument(MultiOnInstrumentor)
    server.reply = lambda path, body: REPLY
    return client_module.MultiOn(api_key="secret", base_url=server.url)


def test_browse(client, telemetry):
    """Browsing is one agent run in the session the service opened."""
    client.browse(cmd="Book a table", url="https://a.test")
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert attributes["gen_ai.operation.name"] == "invoke_agent"
    assert attributes["gen_ai.provider.name"] == "multion"
    assert attributes["gen_ai.conversation.id"] == "s1"
    assert attributes["server.address"] == "127.0.0.1"
    assert "Book a table" in str(attributes["gen_ai.input.messages"])
    assert "Booked" in str(attributes["gen_ai.output.messages"])
    assert "secret" not in str(dict(attributes))


def test_retrieve_and_step(client, telemetry, server):
    """The library wraps its own session client; a step is still one span."""
    server.reply = lambda path, body: {**REPLY, "data": []}
    client.retrieve(cmd="Read the menu", fields=["dish"])
    client.sessions.step("s1", cmd="Click")
    retrieve, step = telemetry.spans()
    assert "Read the menu" in str(retrieve.attributes["gen_ai.input.messages"])
    assert step.attributes["gen_ai.conversation.id"] == "s1"


def test_stream(telemetry):
    """A streamed step's pieces are joined."""
    from multion.base_client import BaseMultiOn

    telemetry.instrument(MultiOnInstrumentor)
    chunks = [
        {"type": "event", "session_id": "s1", "data": {"delta": {"content": text}}}
        for text in ("Boo", "ked")
    ]
    # The session client of 1.3.8 fails on every streamed chunk, instrumented
    # or not, so this uses the one beneath it.
    client = BaseMultiOn(
        api_key="test", base_url="http://a.test", httpx_client=events(chunks)
    )
    stream = client.sessions.step_stream("s1", cmd="Click")
    assert not telemetry.spans()
    assert len(list(stream)) == 2
    (span,) = telemetry.spans()
    assert "Booked" in str(span.attributes["gen_ai.output.messages"])


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(Exception, match="400"):
        client.browse(cmd="Book a table")
    (span,) = telemetry.spans()
    assert "BadRequestError" in span.attributes["error.type"]


async def test_async(client, telemetry, server):
    """The async client is recorded the same way."""
    from multion.client import AsyncMultiOn

    await AsyncMultiOn(api_key="test", base_url=server.url).browse(cmd="Book")
    (span,) = telemetry.spans()
    assert "Booked" in str(span.attributes["gen_ai.output.messages"])


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(MultiOnInstrumentor)
    assert len(instance._patched) == len(instance.patches)
