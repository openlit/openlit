"""Exercise the SDK's lazy Messages response using an in-memory HTTP body."""

import asyncio
import json
from importlib import import_module
from unittest.mock import Mock

import anthropic
import pytest
from anthropic.resources.messages import AsyncMessages
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from packaging.version import Version
from wrapt import FunctionWrapper

from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic.async_anthropic import async_messages

# Anthropic 1.x and newer use HTTPX2, including when HTTPX is installed too.
HTTP = import_module("httpx2" if Version(anthropic.__version__).major >= 1 else "httpx")
REQUEST = {
    "model": "claude-test",
    "max_tokens": 25,
    "messages": [{"role": "user", "content": "Weather?"}],
}
MESSAGE = {
    "id": "msg_1",
    "type": "message",
    "role": "assistant",
    "model": "claude-test",
    "content": [
        {
            "type": "tool_use",
            "id": "tool_1",
            "name": "lookup",
            "input": {"q": "weather"},
        }
    ],
    "stop_reason": "tool_use",
    "stop_sequence": None,
    "usage": {"input_tokens": 3, "output_tokens": 7},
}


class MessageBody(HTTP.AsyncByteStream):
    """Count caller reads and simulate failures independently of the HTTP request."""

    def __init__(self, error=None, *, fail_close=False):
        self.reads = 0
        self.chunks = 0
        self.error = error
        self.fail_close = fail_close

    async def __aiter__(self):
        self.reads += 1
        if self.error is not None:
            raise self.error
        body = json.dumps(MESSAGE).encode()
        for chunk in (body[:5], body[5:]):
            self.chunks += 1
            yield chunk

    async def aclose(self):
        """Let the HTTP transport report close errors."""
        if self.fail_close:
            raise RuntimeError("close failed")


@pytest.fixture(name="instrument")
def instrument_messages(monkeypatch, request):
    """Install only the wrapper under test and capture its telemetry locally."""
    monkeypatch.setenv("ANTHROPIC_OPEN_TELEMETRY", "false")
    OpenlitConfig.reset_to_defaults()
    monkeypatch.setattr(OpenlitConfig, "disable_events", False)
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    metrics = {
        name: Mock()
        for name in (
            "genai_client_operation_duration",
            "genai_client_usage_tokens",
            "genai_cost",
            "genai_server_ttft",
        )
    }
    events = []
    logger = Mock()
    logger.emit.side_effect = lambda event: events.append(
        (event, trace.get_current_span().get_span_context())
    )
    wrapper = async_messages(
        "test",
        "test",
        "test",
        provider.get_tracer(__name__),
        {},
        getattr(request, "param", True),
        metrics,
        False,
        event_provider=logger,
    )
    monkeypatch.setattr(
        AsyncMessages, "create", FunctionWrapper(AsyncMessages.create, wrapper)
    )
    return exporter, metrics, events


def make_client(body):
    """Return a real async client whose request stays on the in-process transport."""

    async def send(_request):
        return HTTP.Response(
            200, headers={"content-type": "application/json"}, stream=body
        )

    return anthropic.AsyncAnthropic(
        api_key="fixture",
        max_retries=0,
        http_client=HTTP.AsyncClient(transport=HTTP.MockTransport(send)),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("reader", ["parse", "custom", "json", "read", "other-task"])
async def test_async_raw_message_records_caller_read(instrument, reader):
    """Lazy reads keep SDK types, cached parsing, tool content and token counts."""
    exporter, metrics, events = instrument
    body = MessageBody()
    async with make_client(body) as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST
        ) as response:
            assert isinstance(response, anthropic.AsyncAPIResponse)
            assert body.reads == 0
            assert not exporter.get_finished_spans()
            if reader == "custom":
                assert await response.parse(to=dict[str, object]) == MESSAGE
            elif reader == "json":
                assert await response.json() == MESSAGE
            elif reader == "read":
                assert json.loads(await response.read()) == MESSAGE
            else:
                message = (
                    await asyncio.create_task(response.parse())
                    if reader == "other-task"
                    else await response.parse()
                )
                assert message is await response.parse()
                assert message.stop_reason == "tool_use"
            if reader in {"parse", "custom", "other-task"}:
                assert len(exporter.get_finished_spans()) == 1
    (span,) = exporter.get_finished_spans()
    assert body.reads == 1
    assert span.attributes["gen_ai.response.id"] == "msg_1"
    assert span.attributes["gen_ai.response.finish_reasons"] == ("tool_use",)
    assert span.attributes["gen_ai.usage.input_tokens"] == 3
    assert span.attributes["gen_ai.usage.output_tokens"] == 7
    assert json.loads(span.attributes["gen_ai.output.messages"])[0]["parts"] == [
        {
            "type": "tool_call",
            "id": "tool_1",
            "name": "lookup",
            "arguments": {"q": "weather"},
        }
    ]
    assert [context for _, context in events] == [span.get_span_context()]
    assert [
        entry.args[0]
        for entry in metrics["genai_client_usage_tokens"].record.call_args_list
    ] == [3, 7]
    assert metrics["genai_client_operation_duration"].record.call_count == 1


@pytest.mark.asyncio
async def test_async_raw_message_closed_unread(instrument):
    """A discarded response releases the body without manufacturing usage."""
    exporter, metrics, events = instrument
    body = MessageBody()
    async with make_client(body) as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST
        ) as response:
            await response.close()
    (span,) = exporter.get_finished_spans()
    assert body.reads == 0
    assert "gen_ai.usage.input_tokens" not in span.attributes
    assert "gen_ai.usage.output_tokens" not in span.attributes
    assert not events
    metrics["genai_client_usage_tokens"].record.assert_not_called()
    metrics["genai_cost"].record.assert_not_called()
    assert metrics["genai_client_operation_duration"].record.call_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("instrument", [True, False], indirect=True)
async def test_async_raw_tool_definitions_follow_content_capture(instrument):
    """Request tool schemas follow the same capture setting as messages."""
    exporter, _, events = instrument
    tools = [
        {
            "name": "lookup",
            "description": "Fixture tool schema",
            "input_schema": {"type": "object", "properties": {"q": {"type": "string"}}},
        }
    ]
    async with make_client(MessageBody()) as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST, tools=tools
        ) as response:
            await response.parse()
    (span,) = exporter.get_finished_spans()
    ((event, _),) = events
    assert ("gen_ai.tool.definitions" in event.attributes) == (
        "gen_ai.output.messages" in span.attributes
    )
    assert span.attributes["gen_ai.usage.output_tokens"] == 7
    assert "openlit.agent.version_hash" in event.attributes


@pytest.mark.asyncio
async def test_async_raw_telemetry_decode_failure_keeps_close_behavior(instrument, monkeypatch):
    """Decoding buffered bytes for telemetry cannot fail an otherwise successful close."""
    exporter, metrics, events = instrument
    decoder = Mock(spec=json)
    decoder.loads.side_effect = RecursionError("telemetry decoder error")
    monkeypatch.setattr("openlit.instrumentation.anthropic.async_anthropic.json", decoder)
    async with make_client(MessageBody()) as client:
        async with client.messages.with_streaming_response.create(**REQUEST) as response:
            assert json.loads(await response.read()) == MESSAGE
    (span,) = exporter.get_finished_spans()
    assert span.attributes["error.type"] == "RecursionError"
    assert sum(event.name == "exception" for event in span.events) == 1
    metrics["genai_client_usage_tokens"].record.assert_not_called()
    assert not events


@pytest.mark.asyncio
async def test_async_raw_message_stops_raw_iteration_without_buffering(instrument):
    """Closing an iterator after its first chunk leaves the rest unread."""
    exporter, metrics, _ = instrument
    body = MessageBody()
    async with make_client(body) as client:
        async with client.messages.with_streaming_response.create(
            **REQUEST
        ) as response:
            chunks = response.iter_bytes()
            assert await anext(chunks) == json.dumps(MESSAGE).encode()[:5]
            await chunks.aclose()
    (span,) = exporter.get_finished_spans()
    assert body.chunks == 1
    assert "gen_ai.usage.output_tokens" not in span.attributes
    metrics["genai_client_usage_tokens"].record.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        "read",
        "close",
        "cancel",
        "iter_bytes",
        "iter_text",
        "iter_lines",
        "cancel-iterator",
    ],
)
async def test_async_raw_message_error_propagates_once(instrument, failure):
    """Read and close errors, including cancellation, retain their SDK behavior."""
    exporter, metrics, _ = instrument
    error = (
        asyncio.CancelledError("cancelled")
        if failure.startswith("cancel")
        else RuntimeError("read failed")
    )
    body = MessageBody(
        None if failure == "close" else error, fail_close=failure == "close"
    )
    async with make_client(body) as client:
        with pytest.raises(type(error)):
            async with client.messages.with_streaming_response.create(
                **REQUEST
            ) as response:
                if failure.startswith("iter_") or failure == "cancel-iterator":
                    method = "iter_bytes" if failure == "cancel-iterator" else failure
                    await anext(getattr(response, method)())
                elif failure != "close":
                    await response.parse()
    (span,) = exporter.get_finished_spans()
    assert span.attributes["error.type"] == type(error).__name__
    assert sum(event.name == "exception" for event in span.events) == 1
    assert metrics["genai_client_operation_duration"].record.call_count == 1
