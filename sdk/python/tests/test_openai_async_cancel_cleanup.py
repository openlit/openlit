"""Tests that cancelling async OpenAI streaming setup ends the span and detaches context."""

import asyncio

import pytest
from opentelemetry import trace as trace_api
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.async_openai import (
    async_chat_completions,
    async_responses,
)


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-openai-async-cancel"), exporter


@pytest.mark.parametrize(
    "wrapper_factory,kwargs",
    [
        (
            async_chat_completions,
            {
                "model": "gpt-4o",
                "messages": [{"role": "user", "content": "ping"}],
                "stream": True,
            },
        ),
        (
            async_responses,
            {
                "model": "gpt-4o",
                "input": "ping",
                "stream": True,
            },
        ),
    ],
    ids=["async_chat_completions", "async_responses"],
)
def test_streaming_setup_cancelled_ends_span_and_detaches_context(
    wrapper_factory, kwargs
):
    tracer, exporter = _tracer_and_exporter()
    wrapper = wrapper_factory(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )

    async def cancelled_create(*_args, **_kwargs):
        await asyncio.sleep(0)
        raise asyncio.CancelledError("user aborted / timeout")

    async def run():
        span_before = trace_api.get_current_span()
        with pytest.raises(asyncio.CancelledError):
            await wrapper(cancelled_create, object(), (), kwargs)
        span_after = trace_api.get_current_span()
        return span_before, span_after

    span_before, span_after = asyncio.run(run())
    finished = exporter.get_finished_spans()

    assert len(finished) == 1
    assert finished[0].attributes.get("error.type") == "CancelledError"
    assert span_after is span_before
    assert not span_after.is_recording()


@pytest.mark.parametrize(
    "wrapper_factory,kwargs",
    [
        (
            async_chat_completions,
            {
                "model": "gpt-4o",
                "messages": [{"role": "user", "content": "ping"}],
                "stream": True,
            },
        ),
        (
            async_responses,
            {
                "model": "gpt-4o",
                "input": "ping",
                "stream": True,
            },
        ),
    ],
    ids=["async_chat_completions", "async_responses"],
)
def test_streaming_setup_cancelled_preserves_cancellation_when_metrics_fail(
    wrapper_factory, kwargs, monkeypatch
):
    def failing_metrics(*_args, **_kwargs):
        raise RuntimeError("metrics backend failed")

    monkeypatch.setattr(
        "openlit.instrumentation.openai.async_openai.record_completion_metrics",
        failing_metrics,
    )

    tracer, exporter = _tracer_and_exporter()
    wrapper = wrapper_factory(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=object(),
        disable_metrics=False,
    )

    async def cancelled_create(*_args, **_kwargs):
        await asyncio.sleep(0)
        raise asyncio.CancelledError("user aborted / timeout")

    async def run():
        span_before = trace_api.get_current_span()
        with pytest.raises(asyncio.CancelledError):
            await wrapper(cancelled_create, object(), (), kwargs)
        span_after = trace_api.get_current_span()
        return span_before, span_after

    span_before, span_after = asyncio.run(run())
    finished = exporter.get_finished_spans()

    assert len(finished) == 1
    assert finished[0].attributes.get("error.type") == "CancelledError"
    assert span_after is span_before
    assert not span_after.is_recording()
