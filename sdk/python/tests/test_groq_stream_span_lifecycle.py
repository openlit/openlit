# pylint: disable=protected-access, duplicate-code, missing-function-docstring
"""Regression tests: the Groq streaming wrappers must end their span on every
exit path.

`TracedSyncStream.__exit__`/`TracedAsyncStream.__aexit__` merely forwarded to
the wrapped stream and there was no `close()`, so the span was
ended only inside the `except StopIteration`/`StopAsyncIteration` handler.
A caller that `break`s out of `with … as stream:` before the stream is
exhausted, or calls `stream.close()` early, never hit that handler, so the
span stayed recording forever and was never exported — the whole call
(span, cost, tokens) was lost. This is the Groq instance of the early-close
streaming-span leak fixed for Anthropic in #1461 and filed for OpenAI in
#1454/#1455.

These tests drive the real `chat`/`async_chat` wrapper factories with a
synthetic Groq-shaped stream and assert the span ends exactly once, with only
the token counts reported before that exit.
"""

import time
from unittest.mock import Mock

import pytest
from opentelemetry import trace as trace_api, context as context_api
from opentelemetry.trace import StatusCode
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
from openlit.instrumentation.groq import groq as sync_mod
from openlit.instrumentation.groq import async_groq as async_mod
from openlit.semcov import SemanticConvention

REQUEST_KWARGS = {
    "model": "llama-3.1-8b-instant",
    "stream": True,
    "messages": [{"role": "user", "content": "Monitor LLM Applications"}],
}

# Two Groq-shaped chunks: a content delta, then a final chunk carrying usage.
CHUNKS = [
    {"choices": [{"delta": {"content": "partial"}, "finish_reason": None}]},
    {
        "choices": [{"delta": {"content": " answer"}, "finish_reason": "stop"}],
        "x_groq": {
            "id": "chatcmpl-1",
            "model": "llama-3.1-8b-instant",
            "system_fingerprint": "fp_test",
            "usage": {"prompt_tokens": 10, "completion_tokens": 5},
        },
    },
]


def _tracer_with_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider.get_tracer(__name__), exporter


def _factory(tracer, *, is_async):
    mod = async_mod if is_async else sync_mod
    make = mod.async_chat if is_async else mod.chat
    return make(
        version="test",
        environment="test",
        application_name="test",
        tracer=tracer,
        pricing_info={},
        capture_message_content=True,
        metrics=None,
        disable_metrics=True,
    )


class FakeSyncStream:
    """Sync context-manager stream shaped like groq's Stream."""

    def __init__(self, chunks=None):
        self._it = iter(CHUNKS if chunks is None else chunks)
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._it)

    def close(self):
        self.closed = True


class FakeAsyncStream:
    """Async context-manager stream shaped like groq's AsyncStream."""

    def __init__(self, chunks=None):
        self._it = iter(CHUNKS if chunks is None else chunks)
        self.closed = False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration from None

    async def close(self):
        # groq's AsyncStream names this `close` (a coroutine) and has no
        # `aclose`; __aexit__ is `await self.close()`. The fake said `aclose`,
        # so the wrapper's unreachable `aclose` override looked reachable and
        # the early-close leak went unnoticed (#1603).
        self.closed = True


async def _acreate(*_a, **_k):
    """Async stand-in for groq's AsyncCompletions.create (awaitable)."""
    return FakeAsyncStream()


def _assert_one_span_without_usage(exporter):
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "expected exactly one exported span"
    attrs = spans[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS not in attrs
    assert SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS not in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST not in attrs


def _assert_one_error_span(exporter):
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "expected exactly one exported span"
    assert spans[0].status.status_code == StatusCode.ERROR
    assert spans[0].attributes[SemanticConvention.ERROR_TYPE] == "RuntimeError"


def test_sync_early_break_inside_with_ends_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=False)

    stream = wrapper(lambda *a, **k: FakeSyncStream(), None, (), REQUEST_KWARGS)
    with stream as s:
        next(s)  # consume one chunk, then leave the block early

    time.sleep(0.05)
    _assert_one_span_without_usage(exporter)


def test_sync_close_finalizes_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=False)

    stream = wrapper(lambda *a, **k: FakeSyncStream(), None, (), REQUEST_KWARGS)
    with stream as s:
        next(s)
        s.close()

    time.sleep(0.05)
    _assert_one_span_without_usage(exporter)


def test_sync_full_consumption_exports_exactly_one_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=False)

    stream = wrapper(lambda *a, **k: FakeSyncStream(), None, (), REQUEST_KWARGS)
    with stream as s:
        for _ in s:
            pass

    time.sleep(0.05)
    (span,) = exporter.get_finished_spans()
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 10
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 5


def test_sync_context_detached_after_early_break():
    """The stream must not leave its span attached to the OTel context."""
    tracer, _ = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=False)

    stream = wrapper(lambda *a, **k: FakeSyncStream(), None, (), REQUEST_KWARGS)
    with stream as s:
        next(s)

    assert trace_api.get_current_span(context_api.get_current()) is trace_api.INVALID_SPAN


def test_sync_exception_inside_with_ends_error_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=False)

    stream = wrapper(lambda *a, **k: FakeSyncStream(), None, (), REQUEST_KWARGS)
    with pytest.raises(RuntimeError, match="stream failed"):
        with stream as s:
            next(s)
            raise RuntimeError("stream failed")

    _assert_one_error_span(exporter)


@pytest.mark.asyncio
async def test_async_early_break_inside_with_ends_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)

    stream = await wrapper(_acreate, None, (), REQUEST_KWARGS)
    async with stream as s:
        await anext(s)

    time.sleep(0.05)
    _assert_one_span_without_usage(exporter)


@pytest.mark.asyncio
async def test_async_close_finalizes_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)

    stream = await wrapper(_acreate, None, (), REQUEST_KWARGS)
    async with stream as s:
        await anext(s)
        await s.close()

    time.sleep(0.05)
    _assert_one_span_without_usage(exporter)


@pytest.mark.asyncio
async def test_async_close_alone_finalizes_span():
    """close() must finalize on its own, with no `async with` around it.

    The sibling test above wraps the call in `async with`, whose `__aexit__`
    finalizes the span whatever close() does — so it passes even when the
    close override is unreachable. That is how #1516 shipped an `aclose`
    override for a library whose stream only has `close`, and why the leak in
    #1603 went unnoticed. Driving close() with no context manager is the only
    arrangement that can see it.
    """
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)

    stream = await wrapper(_acreate, None, (), REQUEST_KWARGS)
    await anext(stream)
    await stream.close()

    time.sleep(0.05)
    _assert_one_span_without_usage(exporter)


@pytest.mark.asyncio
async def test_async_full_consumption_exports_exactly_one_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)

    stream = await wrapper(_acreate, None, (), REQUEST_KWARGS)
    async with stream as s:
        async for _ in s:
            pass

    time.sleep(0.05)
    (span,) = exporter.get_finished_spans()
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 10
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 5


@pytest.mark.asyncio
async def test_async_exception_inside_with_ends_error_span():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)

    stream = await wrapper(_acreate, None, (), REQUEST_KWARGS)
    with pytest.raises(RuntimeError, match="stream failed"):
        async with stream as s:
            await anext(s)
            raise RuntimeError("stream failed")

    _assert_one_error_span(exporter)



def test_sync_read_error_ends_error_span_without_close():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=False)

    class _Stream(FakeSyncStream):
        def __next__(self):
            if self._read:
                raise RuntimeError("stream failed")
            self._read = True
            return super().__next__()

        _read = False

    stream = wrapper(lambda *a, **k: _Stream(), None, (), REQUEST_KWARGS)
    next(stream)
    with pytest.raises(RuntimeError, match="stream failed"):
        next(stream)

    _assert_one_error_span(exporter)


@pytest.mark.asyncio
async def test_async_read_error_ends_error_span_without_close():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)

    class _Stream(FakeAsyncStream):
        _read = False

        async def __anext__(self):
            if self._read:
                raise RuntimeError("stream failed")
            self._read = True
            return await super().__anext__()

    async def acreate(*_a, **_k):
        return _Stream()

    stream = await wrapper(acreate, None, (), REQUEST_KWARGS)
    await anext(stream)
    with pytest.raises(RuntimeError, match="stream failed"):
        await anext(stream)

    _assert_one_error_span(exporter)


@pytest.mark.parametrize(
    ("reports", "expected_input", "expected_output", "cost", "cached"),
    [
        ([None], None, None, None, None),
        ([{}], None, None, None, None),
        ([{"prompt_tokens": 100}], 100, None, None, None),
        ([{"completion_tokens": 12}], None, 12, None, None),
        ([{"prompt_tokens": 0, "completion_tokens": 0}], 0, 0, 0, None),
        ([{"prompt_tokens_details": {"cached_tokens": 0}}], None, None, None, 0),
        (
            [
                {"prompt_tokens": 100, "prompt_tokens_details": {"cached_tokens": 20}},
                {"prompt_tokens": None, "completion_tokens": 12},
            ],
            100,
            12,
            0.114,
            20,
        ),
    ],
)
def test_stream_usage_signals(reports, expected_input, expected_output, cost, cached):
    tracer, exporter = _tracer_with_exporter()
    events = Mock()
    metrics = {
        key: Mock()
        for key in (
            "genai_client_usage_tokens",
            "genai_client_operation_duration",
            "genai_server_tbt",
            "genai_server_ttft",
            "genai_cost",
        )
    }
    prices = {"promptPrice": 1, "completionPrice": 2, "cacheReadPrice": 0.5}
    wrapper = sync_mod.chat(
        version="test",
        environment="test",
        application_name="test",
        tracer=tracer,
        pricing_info={"chat": {REQUEST_KWARGS["model"]: prices}},
        capture_message_content=False,
        metrics=metrics,
        disable_metrics=False,
        event_provider=events,
    )
    chunks = [CHUNKS[0]]
    for usage in reports:
        chunks.append(
            {
                "choices": CHUNKS[1]["choices"],
                "x_groq": {**CHUNKS[1]["x_groq"], "usage": usage},
            }
        )
    with wrapper(
        lambda *a, **k: FakeSyncStream(chunks), None, (), REQUEST_KWARGS
    ) as stream:
        assert list(stream) == chunks

    (span,) = exporter.get_finished_spans()
    assert span.status.status_code == StatusCode.OK
    event = events.emit.call_args.args[0]
    for attrs in (span.attributes, event.attributes):
        assert attrs.get(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS) == expected_input
        assert (
            attrs.get(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS) == expected_output
        )
        if expected_input is None:
            assert SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS not in attrs
        if expected_output is None:
            assert SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS not in attrs
        assert SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS not in attrs
        if cached is None:
            assert SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS not in attrs
        else:
            assert attrs[SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] == cached
    calls = metrics["genai_client_usage_tokens"].record.call_args_list
    assert [call.args[0] for call in calls] == [
        count for count in (expected_input, expected_output) if count is not None
    ]
    if cost is None:
        assert SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE not in span.attributes
        assert SemanticConvention.GEN_AI_USAGE_COST not in span.attributes
        metrics["genai_cost"].record.assert_not_called()
    else:
        assert span.attributes[SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE] == (
            expected_input + expected_output
        )
        assert span.attributes[SemanticConvention.GEN_AI_USAGE_COST] == pytest.approx(
            cost
        )
        assert metrics["genai_cost"].record.call_args.args[0] == pytest.approx(cost)


@pytest.mark.asyncio
async def test_async_usage_only_chunk_keeps_finish_reason():
    tracer, exporter = _tracer_with_exporter()
    wrapper = _factory(tracer, is_async=True)
    chunks = [
        {"choices": CHUNKS[1]["choices"], "usage": None},
        {"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 5}},
    ]

    async def acreate(*_a, **_k):
        return FakeAsyncStream(chunks)

    stream = await wrapper(acreate, None, (), REQUEST_KWARGS)
    async with stream as response:
        assert [chunk async for chunk in response] == chunks

    (span,) = exporter.get_finished_spans()
    assert span.status.status_code == StatusCode.OK
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 10
    assert span.attributes[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 5
    assert span.attributes[SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON] == (
        "stop",
    )
