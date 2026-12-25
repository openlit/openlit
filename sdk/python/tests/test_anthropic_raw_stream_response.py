# pylint: disable=missing-function-docstring
"""Streamed Messages read through the SDK's raw response keep their span.

`messages.with_raw_response.create(stream=True)` and
`messages.with_streaming_response.create(stream=True)` return the SDK's
response object, and the caller reads the events from `parse()`. The span
must collect those events and end once, as `create(stream=True)` does.
"""

import inspect
import json
from importlib import import_module

import anthropic
import pytest
from anthropic.resources.messages import AsyncMessages, Messages
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from packaging.version import Version
from wrapt import FunctionWrapper

from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic.anthropic import messages
from openlit.instrumentation.anthropic.async_anthropic import async_messages

# Anthropic 1.x and newer use HTTPX2, including when HTTPX is installed too.
HTTP = import_module("httpx2" if Version(anthropic.__version__).major >= 1 else "httpx")
REQUEST = {
    "model": "claude-test",
    "max_tokens": 25,
    "stream": True,
    "messages": [{"role": "user", "content": "Weather?"}],
}
EVENTS = [
    {
        "type": "message_start",
        "message": {
            "id": "msg_1",
            "type": "message",
            "role": "assistant",
            "model": "claude-test",
            "content": [],
            "stop_reason": None,
            "stop_sequence": None,
            "usage": {"input_tokens": 7, "output_tokens": 0},
        },
    },
    {
        "type": "content_block_start",
        "index": 0,
        "content_block": {"type": "text", "text": ""},
    },
    {
        "type": "content_block_delta",
        "index": 0,
        "delta": {"type": "text_delta", "text": "Sunny"},
    },
    {"type": "content_block_stop", "index": 0},
    {
        "type": "message_delta",
        "delta": {"stop_reason": "end_turn", "stop_sequence": None},
        "usage": {"output_tokens": 3},
    },
    {"type": "message_stop"},
]
SSE = "".join(
    f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in EVENTS
).encode()


def _response(_request):
    return HTTP.Response(
        200, headers={"content-type": "text/event-stream"}, content=SSE
    )


async def _async_response(request):
    return _response(request)


@pytest.fixture(name="exporter")
def instrument_create(monkeypatch):
    """Install only the two create wrappers and capture their spans locally."""
    monkeypatch.setenv("ANTHROPIC_OPEN_TELEMETRY", "false")
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer(__name__)
    args = ("test", "test", "test", tracer, {}, True, None, True)
    monkeypatch.setattr(
        Messages, "create", FunctionWrapper(Messages.create, messages(*args))
    )
    monkeypatch.setattr(
        AsyncMessages,
        "create",
        FunctionWrapper(AsyncMessages.create, async_messages(*args)),
    )
    return exporter


def _client():
    return anthropic.Anthropic(
        api_key="fixture",
        max_retries=0,
        http_client=HTTP.Client(transport=HTTP.MockTransport(_response)),
    )


def _async_client():
    return anthropic.AsyncAnthropic(
        api_key="fixture",
        max_retries=0,
        http_client=HTTP.AsyncClient(transport=HTTP.MockTransport(_async_response)),
    )


def _only_span(exporter):
    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    return spans[0]


def _assert_full_stream(exporter):
    span = _only_span(exporter)
    assert span.attributes["gen_ai.response.id"] == "msg_1"
    assert span.attributes["gen_ai.usage.output_tokens"] == 3
    assert span.attributes["gen_ai.response.finish_reasons"] == ("end_turn",)


def test_sync_with_raw_response_stream_exports_span(exporter):
    response = _client().messages.with_raw_response.create(**REQUEST)
    stream = response.parse()
    assert response.parse() is stream
    assert [event.type for event in stream][-1] == "message_stop"
    _assert_full_stream(exporter)


def test_sync_with_streaming_response_stream_records_events(exporter):
    with _client().messages.with_streaming_response.create(**REQUEST) as response:
        assert response.headers["content-type"] == "text/event-stream"
        events = list(response.parse())
    assert events[-1].type == "message_stop"
    _assert_full_stream(exporter)


def test_sync_with_streaming_response_early_exit_ends_span(exporter):
    with _client().messages.with_streaming_response.create(**REQUEST) as response:
        for _event in response.parse():
            break
    assert _only_span(exporter).attributes["gen_ai.response.id"] == "msg_1"


def test_sync_with_streaming_response_unparsed_ends_span(exporter):
    with _client().messages.with_streaming_response.create(**REQUEST):
        pass
    _only_span(exporter)


@pytest.mark.asyncio
async def test_async_with_raw_response_stream_exports_span(exporter):
    async with _async_client() as client:
        response = await client.messages.with_raw_response.create(**REQUEST)
        # The legacy raw response of anthropic 0.x parses synchronously.
        stream = response.parse()
        if inspect.isawaitable(stream):
            stream = await stream
        events = [event async for event in stream]
    assert events[-1].type == "message_stop"
    _assert_full_stream(exporter)


@pytest.mark.asyncio
async def test_async_with_streaming_response_stream_records_events(exporter):
    async with _async_client() as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST
        ) as response:
            events = [event async for event in await response.parse()]
    assert events[-1].type == "message_stop"
    _assert_full_stream(exporter)


@pytest.mark.asyncio
async def test_async_with_streaming_response_early_exit_ends_span(exporter):
    async with _async_client() as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST
        ) as response:
            async for _event in await response.parse():
                break
    assert _only_span(exporter).attributes["gen_ai.response.id"] == "msg_1"


def _broken_parse(*_args, **_kwargs):
    raise RuntimeError("parse failed")


def test_sync_with_raw_response_parse_error_ends_span(exporter, monkeypatch):
    response = _client().messages.with_raw_response.create(**REQUEST)
    monkeypatch.setattr(response.__wrapped__, "parse", _broken_parse)
    with pytest.raises(RuntimeError):
        response.parse()
    assert _only_span(exporter).status.status_code.name == "ERROR"


@pytest.mark.asyncio
async def test_async_with_streaming_response_parse_error_ends_span(
    exporter, monkeypatch
):
    async def broken_parse(*_args, **_kwargs):
        raise RuntimeError("parse failed")

    async with _async_client() as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST
        ) as response:
            monkeypatch.setattr(response.__wrapped__, "parse", broken_parse)
            with pytest.raises(RuntimeError):
                await response.parse()
            assert _only_span(exporter).status.status_code.name == "ERROR"
