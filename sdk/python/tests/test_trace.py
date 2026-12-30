"""``openlit.trace`` and ``openlit.start_trace``, for the app's own functions."""

import json
from contextlib import asynccontextmanager, contextmanager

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


@pytest.mark.parametrize(
    "arguments",
    [
        {"credentials": "hunter2"},
        {"private_key": "hunter2"},
        # The patterns find these, also where the name is not a secret key.
        {"password": "hunter2"},
        {"hf_token": "hunter2"},
    ],
)
def test_secret_keys_are_redacted(record, arguments):
    """Values are recorded as JSON text, where the names still tell."""
    openlit.trace(lambda **given: given)(**arguments)
    (span,) = record()
    assert "hunter2" not in span.to_json()


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (
            '{"credentials": "x", "city": "Köln", "to": "a@b.co"}',
            '{"credentials": "[REDACTED:secret]", "city": "Köln", "to": "[REDACTED:email]"}',
        ),
        (
            '{"all": [{"Authorization": "ApiKey x"}, {"credentials": {"pin": ["}"]}}]}',
            '{"all": [{"Authorization": "[REDACTED:secret]"}, {"credentials": "[REDACTED:secret]"}]}',
        ),
        # Everything else keeps its exact text: numbers, repeated keys, escapes.
        (
            r'{"credentials": "x", "credentials": "", "n": 1e400, "id": 1.10, "cut": "\ud83d", "é": 1}',
            r'{"credentials": "[REDACTED:secret]", "credentials": "", "n": 1e400, "id": 1.10, "cut": "\ud83d", "é": 1}',
        ),
        # JSON text in JSON text, like the arguments of a tool call.
        (
            r'{"arguments": "{\"credentials\": \"x\", \"n\": 1.10}"}',
            r'{"arguments": "{\"credentials\": \"[REDACTED:secret]\", \"n\": 1.10}"}',
        ),
        # Cut off by a length limit.
        ('{"credentials": {"pin": "12', '{"credentials": "[REDACTED:secret]"'),
        (
            "[" * 5_000 + '{"credentials": "x"}' + "]" * 5_000,
            "[" * 5_000 + '{"credentials": "[REDACTED:secret]"}' + "]" * 5_000,
        ),
        # Nothing to hide, or not JSON: as it was.
        ('{ "credentials": "", "max_tokens": 5 }', None),
        ("[credentials] are not here", None),
        ("[" * 100_000, None),
    ],
)
def test_redaction_of_json_text(text, expected):
    """Only what is secret changes."""
    changed = {} if expected is None else {"key": expected}
    assert Redactor().attributes({"key": text}) == changed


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
