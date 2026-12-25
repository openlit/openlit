"""Cancelled async response parses must close the raw response."""

import asyncio
from types import SimpleNamespace

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.async_openai import async_chat_completions


class _CancelledResponse:
    def __init__(self):
        self.closed = False

    async def parse(self):
        """Simulate a caller cancelling the parse."""
        raise asyncio.CancelledError

    async def close(self):
        """Record that the raw response was closed."""
        self.closed = True


def _wrapper():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return (
        async_chat_completions(
            version="test-version",
            environment="test-env",
            application_name="test-app",
            tracer=tracer_provider.get_tracer("test-openai-streaming-cancel"),
            pricing_info={},
            capture_message_content=True,
            metrics=None,
            disable_metrics=True,
        ),
        exporter,
    )


@pytest.mark.asyncio
async def test_cancelled_parse_closes_the_raw_response():
    """A cancelled parse closes the raw response and ends one error span."""
    response = _CancelledResponse()

    async def fake_create(*_args, **_kwargs):
        return response

    wrapper, exporter = _wrapper()
    returned = await wrapper(
        fake_create,
        SimpleNamespace(_client=SimpleNamespace(base_url="http://localhost:11434/v1")),
        [],
        {
            "model": "gpt-4o-mini",
            "messages": [{"role": "user", "content": "ping"}],
        },
    )

    with pytest.raises(asyncio.CancelledError):
        await returned.parse()

    assert response.closed
    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    assert spans[0].status.status_code == StatusCode.ERROR
