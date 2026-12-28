"""Replicate, against a local server."""

import pytest

from openlit.instrumentation.replicate import ReplicateInstrumentor

library = pytest.importorskip("replicate")

MODEL = "meta/llama"
INPUT = {"prompt": "Weather?", "temperature": 0.5, "max_new_tokens": 50}


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(ReplicateInstrumentor)
    server.reply = lambda path, body: {
        "id": "p1",
        "model": MODEL,
        "version": "v",
        "status": "succeeded",
        "input": body["input"] if body else {},
        "output": ["Sun", "ny"],
        "logs": "",
        "urls": {"get": f"{server.url}/p1", "cancel": f"{server.url}/p1/cancel"},
        "created_at": "2026-01-01T00:00:00Z",
    }
    return library.Client(api_token="test", base_url=server.url)


def check(span):
    """What every way of running a model records."""
    attributes = span.attributes
    assert span.name == f"generate_content {MODEL}"
    assert attributes["gen_ai.provider.name"] == "replicate"
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert attributes["gen_ai.request.max_tokens"] == 50
    assert attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "Weather?"
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"


def test_run(client, telemetry):
    """Text that comes in pieces is joined."""
    assert "".join(client.run(MODEL, input=INPUT)) == "Sunny"
    (span,) = telemetry.spans()
    check(span)


async def test_async_run(client, telemetry):
    """Async runs are recorded the same way."""
    output = await client.async_run(MODEL, input=INPUT)
    if hasattr(output, "__aiter__"):
        output = [piece async for piece in output]
    assert "".join(output) == "Sunny"
    (span,) = telemetry.spans()
    check(span)


def test_error(client, telemetry, server):
    """A failed run is recorded and still raises."""
    server.reply = lambda path, body: 422
    with pytest.raises(library.exceptions.ReplicateError):
        client.run(MODEL, input=INPUT)
    (span,) = telemetry.spans()
    assert not span.status.is_ok
