"""``openlit.trace`` and ``openlit.start_trace``, for the app's own functions."""

import json
from contextlib import asynccontextmanager, contextmanager
from functools import partial, wraps

import pytest
from opentelemetry import trace as otel
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

import openlit
from openlit._pricing import Pricing
from openlit._processor import OpenLITSpanProcessor
from openlit._redact import Redactor


@pytest.fixture(name="record")
def _record(monkeypatch):
    """Send the app's spans to memory, and return them by a call."""
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    processor = OpenLITSpanProcessor(
        Pricing(), redactor=Redactor(), max_content_length=30
    )
    provider.add_span_processor(processor)
    monkeypatch.setattr(otel, "get_tracer", provider.get_tracer)
    return exporter.get_finished_spans


class Hostile:
    """A value whose own code fails."""

    def __repr__(self):
        raise RuntimeError("no text for you")

    __str__ = __repr__


def test_values_are_json(record):
    """Text stays text. Anything else is JSON, as in the other SDKs."""

    @openlit.trace
    def search(query, limit=1, **_options):
        return {"found": [query, True, None], "limit": limit}

    search("Köln", limit=2)
    (span,) = record()
    assert span.name == "search"
    assert span.kind is otel.SpanKind.INTERNAL
    assert span.attributes["openlit.function.args"] == '["Köln"]'
    assert json.loads(span.attributes["openlit.function.kwargs"]) == {"limit": 2}
    result = span.attributes["openlit.function.result"]
    assert result == '{"found":["Köln",true,null],"l...'


def test_nothing_is_cut_before_redaction(record):
    """Half a secret would no longer be found, and be recorded."""
    openlit.trace(lambda text: text)("my key is sk-abcdefghijklmnopqrstuvwxyz")
    (span,) = record()
    assert "sk-" not in span.to_json()
    recorded = span.attributes["openlit.function.result"]
    assert recorded.startswith("my key is [REDACTED:")


def test_values_that_cannot_be_recorded(record):
    """They are the app's, so whatever is wrong with them must not reach it."""
    circular = []
    circular.append(circular)
    function = openlit.trace(lambda _value: "fine")
    assert function(Hostile()) == "fine"
    assert function({(1, 2): "a"}) == "fine"
    assert function(circular) == "fine"
    first, second, third = record()
    assert "openlit.function.args" not in first.attributes
    assert second.attributes["openlit.function.args"] == "({(1, 2): 'a'},)"
    assert third.attributes["openlit.function.args"] == "([[...]],)"


async def test_errors_have_a_type(record):
    """Failures can be told apart, whichever kind of function it was."""

    @openlit.trace
    def broken():
        raise KeyError("x")

    @openlit.trace
    async def broken_async():
        raise KeyError("x")

    with pytest.raises(KeyError):
        broken()
    with pytest.raises(KeyError):
        await broken_async()
    with pytest.raises(json.JSONDecodeError), openlit.start_trace("block"):
        json.loads("{")
    spans = record()
    types = [span.attributes["error.type"] for span in spans]
    assert types == ["KeyError", "KeyError", "json.decoder.JSONDecodeError"]
    assert not any(span.status.is_ok for span in spans)


def test_the_end_of_an_iterator_is_no_error(record):
    """A traced ``__next__`` raises when it is done."""

    @openlit.trace
    def step():
        return next(iter([]))

    with pytest.raises(StopIteration):
        step()
    (span,) = record()
    assert "error.type" not in span.attributes


def _current():
    return getattr(otel.get_current_span(), "name", None)


def test_callables_that_are_not_functions(record):
    """They have no name of their own, so they get that of what they run."""

    def add(first, second):
        return first + second

    class Double:
        """A callable object."""

        def __call__(self, value):
            return value * 2

    assert openlit.trace(partial(add, 1))(2) == 3
    assert openlit.trace(partial(partial(add, 1), 2))() == 3
    assert openlit.trace(Double())(2) == 4
    assert openlit.trace(partial(Double(), 2))() == 4
    assert openlit.trace(str.upper)("a") == "A"
    spans = record()
    assert [span.name for span in spans] == ["add", "add", "Double", "Double", "upper"]
    names = [span.attributes["code.function.name"] for span in spans]
    here = f"{__name__}.test_callables_that_are_not_functions.<locals>"
    assert names == [
        f"{here}.add",
        f"{here}.add",
        f"{here}.Double.__call__",
        f"{here}.Double.__call__",
        "str.upper",
    ]


async def test_async_callables_that_are_not_functions(record):
    """The span lasts until they are done, and has their result."""

    class Double:
        """An async callable object."""

        async def __call__(self, value):
            assert _current() == "Double"
            return value * 2

    class Count:
        """A callable object that yields."""

        def __call__(self, limit):
            for number in range(limit):
                assert _current() == "Count"
                yield number

    assert await openlit.trace(Double())(2) == 4
    assert await openlit.trace(partial(Double(), 3))() == 6
    steps = openlit.trace(Count())(2)
    assert next(steps) == 0
    assert len(record()) == 2
    assert list(steps) == [1]
    first, second, third = record()
    assert first.attributes["openlit.function.result"] == "4"
    assert second.attributes["openlit.function.result"] == "6"
    assert "openlit.function.result" not in third.attributes


async def test_async_over_a_function_that_is_not(record):
    """What runs decides how long the span lasts, not what is decorated."""

    def double(value):
        return value * 2

    @wraps(double)
    async def later(value):
        assert _current() == "double"
        return double(value)

    class Later:
        """An async callable object with the name of what it decorates."""

        def __init__(self, function):
            wraps(function)(self)

        async def __call__(self, value):
            return await later(value)

    assert await openlit.trace(later)(2) == 4
    assert await openlit.trace(Later(double))(2) == 4
    assert await openlit.trace(partial(Later(double), 2))() == 4
    spans = record()
    assert [span.name for span in spans] == ["double"] * 3
    results = [span.attributes["openlit.function.result"] for span in spans]
    assert results == ["4"] * 3


def test_generator(record):
    """The span lasts as long as the generator, and is not the caller's."""

    @openlit.trace
    def count(limit):
        for number in range(limit):
            assert _current() == "count"
            yield number
        return "done"

    steps = count(2)
    assert next(steps) == 0
    assert not record()
    assert _current() is None
    assert next(steps) == 1
    with pytest.raises(StopIteration) as stop:
        next(steps)
    assert stop.value.value == "done"
    (span,) = record()
    assert span.attributes["openlit.function.args"] == "[2]"
    assert "error.type" not in span.attributes


def test_generator_stopped_early_or_failing(record):
    """Stopping is fine. An error inside, or thrown in, is recorded."""

    @openlit.trace
    def numbers():
        yield 1
        raise ValueError("no more")

    for _ in numbers():
        break
    with pytest.raises(ValueError):
        list(numbers())
    stopped, failed = record()
    assert stopped.status.is_unset
    assert failed.attributes["error.type"] == "ValueError"

    cleaned = []

    @contextmanager
    @openlit.trace
    def resource():
        try:
            yield "r"
        finally:
            cleaned.append(True)

    with pytest.raises(OSError), resource():
        raise OSError("disk")
    assert cleaned
    assert record()[-1].attributes["error.type"] == "OSError"


async def test_async_generator(record):
    """Async generators behave the same, and can be sent to and thrown into."""
    seen = []

    @openlit.trace
    async def echo():
        try:
            while True:
                assert _current() == "echo"
                seen.append((yield len(seen)))
        finally:
            seen.append("closed")

    steps = echo()
    assert await steps.asend(None) == 0
    assert _current() is None
    assert await steps.asend("a") == 1
    assert not record()
    await steps.aclose()
    assert seen == ["a", "closed"]
    (span,) = record()
    assert span.status.is_unset

    @asynccontextmanager
    @openlit.trace
    async def resource():
        try:
            yield "r"
        except OSError:
            seen.append("handled")

    async with resource():
        raise OSError("disk")
    assert seen[-1] == "handled"
    assert record()[-1].status.is_unset

    @openlit.trace
    async def broken():
        yield 1
        raise ValueError("no more")

    with pytest.raises(ValueError):
        _ = [item async for item in broken()]
    assert record()[-1].attributes["error.type"] == "ValueError"
