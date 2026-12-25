# pylint: disable=protected-access, missing-function-docstring
"""Regression tests: the Anthropic streaming wrappers must end their span on
every exit path.

`TracedMessageStreamManager.__exit__` ended the span only when the `with`
block raised; leaving the block early (a `break` before `StopIteration`, or a
bare `stream.close()`) left the span recording forever, so it was never
exported and its telemetry was lost — the Anthropic instance of the early-
close streaming bug filed for OpenAI in #1454. These tests drive the real
`messages_stream`/`async_messages_stream` wrapper factories with synthetic
managers and event streams shaped like the anthropic SDK's, and assert the
span ends exactly once on each exit path. `messages.create(stream=True)` is
covered separately: that call returns the stream itself, so `close()` is the
only finalizer.
"""

import time

import pytest
from opentelemetry import trace as trace_api
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from opentelemetry.trace import StatusCode

from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic import anthropic as sync_mod
from openlit.instrumentation.anthropic import async_anthropic as async_mod

REQUEST_KWARGS = {"model": "claude-3-5-sonnet-latest"}

EVENTS = [
    {
        "type": "message_start",
        "message": {
            "id": "msg_01",
            "model": "claude-3-5-sonnet-latest",
            "role": "assistant",
            "usage": {"input_tokens": 10, "output_tokens": 1},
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
        "delta": {"type": "text_delta", "text": "partial answer"},
    },
    {"type": "content_block_stop", "index": 0},
    {
        "type": "message_delta",
        "delta": {"stop_reason": "end_turn"},
        "usage": {"output_tokens": 5},
    },
    {"type": "message_stop"},
]


def _tracer_with_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider.get_tracer(__name__), exporter


def _factory(tracer, *, is_async):
    mod = async_mod if is_async else sync_mod
    make = mod.async_messages_stream if is_async else mod.messages_stream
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


def _direct_factory(tracer, *, is_async):
    """`.create(stream=True)`'s wrapper, not the `.stream()` manager above:
    it wraps the raw stream directly, so `TracedStream`/`TracedAsyncStream`
    themselves are the with-block's context manager."""
    mod = async_mod if is_async else sync_mod
    make = mod.async_messages if is_async else mod.messages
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


class FakeRawStream:
    """Sync/async event stream shaped like anthropic's MessageStream."""

    def __init__(self):
        self._it = iter(EVENTS)
        self.closed = False

    def __iter__(self):
        return self

    def __next__(self):
        return next(self._it)

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration from None

    def close(self):
        """Record that the caller closed the stream without draining it."""
        self.closed = True


class FakeAsyncRawStream:
    """Async event stream shaped like anthropic's AsyncMessageStream.

    `close` is a coroutine and there is no `aclose`, matching
    `anthropic/lib/streaming/_messages.py` and `anthropic/_streaming.py`. The
    fake has to mirror the library rather than the wrapper, otherwise an
    override the caller can never reach would still look reachable here.
    """

    def __init__(self, close_error=None):
        self._it = iter(EVENTS)
        self.closed = False
        self._close_error = close_error

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration from None

    async def close(self):
        """Record that the caller closed the stream without draining it."""
        self.closed = True
        if self._close_error is not None:
            raise self._close_error


class FakeSelfManagingStream(FakeRawStream):
    """The `create(stream=True)` object is its own context manager, unlike
    `.stream()`'s separate manager/stream pair modeled by `FakeManager`."""

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False


class FakeManager:
    """Context manager shaped like anthropic's MessageStreamManager."""

    def __init__(self, stream):
        self._stream = stream

    def __enter__(self):
        return self._stream

    def __exit__(self, *exc):
        return False

    async def __aenter__(self):
        return self._stream

    async def __aexit__(self, *exc):
        return False


def test_sync_early_break_inside_with_ends_span():
    """Leaving the with-block after one event must still end the span."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=False)

    manager = factory(lambda *a, **k: FakeManager(FakeRawStream()), None, (), REQUEST_KWARGS)
    with manager as stream:
        next(stream)  # consume one event, then leave the block early

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "early exit must still end and export the span"
    assert spans[0].attributes["gen_ai.usage.output_tokens"] == 1


def test_sync_full_consumption_exports_exactly_one_span():
    """Draining the sync stream must export exactly one finished span."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=False)

    manager = factory(lambda *a, **k: FakeManager(FakeRawStream()), None, (), REQUEST_KWARGS)
    with manager as stream:
        for _ in stream:
            pass

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    # The final count includes the tokens reported at message_start.
    assert spans[0].attributes["gen_ai.usage.output_tokens"] == 5


def test_sync_close_finalizes_span():
    """Calling close() inside the with-block must finalize the span once."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=False)

    manager = factory(lambda *a, **k: FakeManager(FakeRawStream()), None, (), REQUEST_KWARGS)
    with manager as stream:
        next(stream)
        stream.close()

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "close() must finalize the span exactly once"


@pytest.mark.asyncio
async def test_async_early_break_inside_with_ends_span():
    """Leaving the async with-block after one event must still end the span."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=True)

    manager = factory(lambda *a, **k: FakeManager(FakeRawStream()), None, (), REQUEST_KWARGS)
    async with manager as stream:
        await anext(stream)

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "early async exit must still end and export the span"
    assert spans[0].attributes["gen_ai.usage.output_tokens"] == 1


@pytest.mark.asyncio
async def test_async_full_consumption_exports_exactly_one_span():
    """Draining the async stream must export exactly one finished span."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=True)

    manager = factory(lambda *a, **k: FakeManager(FakeRawStream()), None, (), REQUEST_KWARGS)
    async with manager as stream:
        async for _ in stream:
            pass

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    # The final count includes the tokens reported at message_start.
    assert spans[0].attributes["gen_ai.usage.output_tokens"] == 5


@pytest.mark.asyncio
async def test_async_close_finalizes_span_before_block_exit():
    """`await stream.close()` must finalize the span at that moment.

    The span count is checked inside the `async with` block on purpose:
    `__aexit__` finalizes unconditionally, so a check placed after it passes
    whether or not `close()` is reachable.
    """
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=True)

    raw = FakeAsyncRawStream()
    manager = factory(lambda *a, **k: FakeManager(raw), None, (), REQUEST_KWARGS)
    async with manager as stream:
        await anext(stream)
        await stream.close()

        time.sleep(0.1)
        spans = exporter.get_finished_spans()
        assert len(spans) == 1, "close() must finalize the span exactly once"

    assert raw.closed, "close() must still close the wrapped stream"
    assert len(exporter.get_finished_spans()) == 1, (
        "leaving the block after close() must not export a second span"
    )


@pytest.mark.asyncio
async def test_async_close_override_matches_the_sdk_name():
    """The override must be `close`; anthropic defines no `aclose`.

    Naming it `aclose` would leave `await stream.close()` falling through
    `__getattr__` to the wrapped stream, so the span would never finalize.
    """
    tracer, _ = _tracer_with_exporter()
    factory = _factory(tracer, is_async=True)

    manager = factory(lambda *a, **k: FakeManager(FakeAsyncRawStream()), None, (),
                      REQUEST_KWARGS)
    async with manager as stream:
        await anext(stream)
        assert "close" in type(stream).__dict__, "wrapper must override close()"
        assert "aclose" not in type(stream).__dict__, (
            "anthropic streams define close(), not aclose()"
        )
        await stream.close()


@pytest.mark.asyncio
async def test_async_close_exports_span_when_wrapped_close_raises():
    """A failing wrapped close() must still export the span, then re-raise.

    The override's `finally` is the only thing that keeps this from leaking.
    An await-then-finalize without `finally` passes the success test above.
    """
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=True)

    raw = FakeAsyncRawStream(close_error=RuntimeError("close failed"))
    manager = factory(lambda *a, **k: FakeManager(raw), None, (), REQUEST_KWARGS)
    async with manager as stream:
        await anext(stream)
        with pytest.raises(RuntimeError, match="close failed"):
            await stream.close()

        time.sleep(0.1)
        assert len(exporter.get_finished_spans()) == 1

    assert raw.closed
    assert len(exporter.get_finished_spans()) == 1


@pytest.mark.asyncio
async def test_async_create_close_alone_finalizes_span():
    """`messages.create(stream=True)` returns the stream, not a manager.

    Nothing runs after `close()` here, so a dead override leaks the span
    permanently. The `.stream()` tests above cannot see that class.
    """
    tracer, exporter = _tracer_with_exporter()
    factory = async_mod.async_messages(
        version="test",
        environment="test",
        application_name="test",
        tracer=tracer,
        pricing_info={},
        capture_message_content=True,
        metrics=None,
        disable_metrics=True,
    )
    raw = FakeAsyncRawStream()

    async def wrapped(*_args, **_kwargs):
        return raw

    stream = await factory(
        wrapped, None, (), {**REQUEST_KWARGS, "stream": True}
    )
    await anext(stream)
    assert len(exporter.get_finished_spans()) == 0

    await stream.close()

    time.sleep(0.1)
    assert raw.closed
    assert len(exporter.get_finished_spans()) == 1
    assert "close" in type(stream).__dict__


class FailingManager:
    """Manager whose enter raises, like an HTTP 500 during the request."""

    def __enter__(self):
        raise RuntimeError("server error")

    def __exit__(self, *exc):
        return False

    async def __aenter__(self):
        raise RuntimeError("server error")

    async def __aexit__(self, *exc):
        return False


def test_sync_enter_failure_ends_span_and_restores_context():
    """A failed request inside manager __enter__ must not leak the span (#1765)."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=False)

    before = trace_api.get_current_span().get_span_context()
    manager = factory(lambda *a, **k: FailingManager(), None, (), REQUEST_KWARGS)
    with pytest.raises(RuntimeError, match="server error"):
        with manager:
            pass  # never reached: the request fails before the stream opens

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "failed stream request must still end and export the span"
    assert spans[0].status.status_code == StatusCode.ERROR
    assert trace_api.get_current_span().get_span_context() == before, (
        "the failed call's span context must not leak onto later calls"
    )


@pytest.mark.asyncio
async def test_async_enter_failure_ends_span_and_restores_context():
    """A failed request inside manager __aenter__ must not leak the span (#1765)."""
    tracer, exporter = _tracer_with_exporter()
    factory = _factory(tracer, is_async=True)

    before = trace_api.get_current_span().get_span_context()
    manager = factory(lambda *a, **k: FailingManager(), None, (), REQUEST_KWARGS)
    with pytest.raises(RuntimeError, match="server error"):
        async with manager:
            pass  # never reached: the request fails before the stream opens

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "failed stream request must still end and export the span"
    assert spans[0].status.status_code == StatusCode.ERROR
    assert trace_api.get_current_span().get_span_context() == before, (
        "the failed call's span context must not leak onto later calls"
    )


def test_sync_exception_through_with_block_still_ends_span():
    """An exception raised inside the with-block never hits StopIteration
    either, and must still end and export the span like an early break."""
    tracer, exporter = _tracer_with_exporter()
    wrapper = _direct_factory(tracer, is_async=False)

    stream = wrapper(
        lambda *a, **k: FakeSelfManagingStream(),
        None,
        (),
        {**REQUEST_KWARGS, "stream": True},
    )
    with pytest.raises(RuntimeError):
        with stream as s:
            next(s)
            raise RuntimeError("boom")

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "an exception through the with-block must still end and export the span"
    assert spans[0].status.status_code == StatusCode.ERROR
    assert spans[0].attributes.get("error.type") == "RuntimeError"


@pytest.mark.asyncio
async def test_async_exception_through_with_block_still_ends_span():
    """The async twin: an exception through the async with-block must still
    end and export the span."""
    tracer, exporter = _tracer_with_exporter()
    wrapper = _direct_factory(tracer, is_async=True)

    async def wrapped(*_a, **_k):
        return FakeSelfManagingStream()

    stream = await wrapper(wrapped, None, (), {**REQUEST_KWARGS, "stream": True})
    with pytest.raises(RuntimeError):
        async with stream as s:
            await anext(s)
            raise RuntimeError("boom")

    time.sleep(0.1)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1, "an exception through the async with-block must still end and export the span"
    assert spans[0].status.status_code == StatusCode.ERROR
    assert spans[0].attributes.get("error.type") == "RuntimeError"
