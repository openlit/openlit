"""Ollama >= 0.33.3 reports ``prompt_eval_cached_count``.

The cache-read subset must reach ``gen_ai.usage.cache_read.input_tokens`` on
chat and generate spans, streaming and non-streaming.
"""

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
from openlit.instrumentation.ollama.ollama import chat, generate

CACHE_READ_ATTR = "gen_ai.usage.cache_read.input_tokens"


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-ollama-cache"), exporter


def _wrapper(tracer, operation):
    return operation(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )


def _chat_response():
    return {
        "model": "llama3.2",
        "message": {"role": "assistant", "content": "hi"},
        "done": True,
        "done_reason": "stop",
        "eval_count": 2,
        "prompt_eval_count": 1000,
        "prompt_eval_cached_count": 990,
    }


def _generate_response():
    return {
        "model": "llama3.2",
        "response": "hi",
        "done": True,
        "done_reason": "stop",
        "eval_count": 2,
        "prompt_eval_count": 1000,
        "prompt_eval_cached_count": 990,
    }


def _stop_chunk(**extra):
    return {
        "message": {"role": "assistant", "content": ""},
        "done": True,
        "done_reason": "stop",
        "eval_count": 2,
        "prompt_eval_count": 1000,
        "prompt_eval_cached_count": 990,
        "model": "llama3.2",
        **extra,
    }


def _generate_stop_chunk():
    chunk = _stop_chunk()
    chunk.pop("message")
    chunk["response"] = ""
    return chunk


def _stream(chunks):
    def _generate():
        yield from chunks

    return _generate()


def test_chat_non_stream_sets_cache_read_tokens():
    """Non-streaming chat reports the cached prompt-token subset."""
    tracer, exporter = _tracer_and_exporter()
    traced = _wrapper(tracer, chat)(
        lambda *_args, **_kwargs: _chat_response(),
        object(),
        [],
        {"json": {"model": "llama3.2", "messages": [{"role": "user", "content": "ping"}]}},
    )

    assert traced["prompt_eval_cached_count"] == 990

    span = exporter.get_finished_spans()[0]
    assert span.attributes[CACHE_READ_ATTR] == 990


def test_chat_stream_sets_cache_read_tokens():
    """Streamed chat reports the cache-read count from the final chunk."""
    tracer, exporter = _tracer_and_exporter()
    traced = _wrapper(tracer, chat)(
        lambda *_args, **_kwargs: _stream(
            [{"message": {"role": "assistant", "content": "hi"}, "done": False}, _stop_chunk()]
        ),
        object(),
        [],
        {"stream": True, "json": {"model": "llama3.2", "messages": [{"role": "user", "content": "ping"}]}},
    )

    list(traced)

    span = exporter.get_finished_spans()[0]
    assert span.attributes[CACHE_READ_ATTR] == 990


def test_chat_stream_keeps_cache_read_when_eval_count_is_zero():
    """A zero output count does not drop the reported cache-read subset."""
    chunk = _stop_chunk()
    chunk["eval_count"] = 0

    tracer, exporter = _tracer_and_exporter()
    traced = _wrapper(tracer, chat)(
        lambda *_args, **_kwargs: _stream([chunk]),
        object(),
        [],
        {"stream": True, "json": {"model": "llama3.2", "messages": [{"role": "user", "content": "ping"}]}},
    )

    list(traced)

    span = exporter.get_finished_spans()[0]
    assert span.attributes[CACHE_READ_ATTR] == 990


def test_absent_cache_read_count_is_not_reported():
    """An absent cached count leaves the cache-read span attribute unset."""
    response = _chat_response()
    response.pop("prompt_eval_cached_count")

    tracer, exporter = _tracer_and_exporter()
    _wrapper(tracer, chat)(
        lambda *_args, **_kwargs: response,
        object(),
        [],
        {"json": {"model": "llama3.2", "messages": [{"role": "user", "content": "ping"}]}},
    )

    span = exporter.get_finished_spans()[0]
    assert CACHE_READ_ATTR not in span.attributes


def test_generate_non_stream_sets_cache_read_tokens():
    """Non-streaming generate reports the cached prompt-token subset."""
    tracer, exporter = _tracer_and_exporter()
    traced = _wrapper(tracer, generate)(
        lambda *_args, **_kwargs: _generate_response(),
        object(),
        [],
        {"json": {"model": "llama3.2", "prompt": "ping"}},
    )

    assert traced["prompt_eval_cached_count"] == 990

    span = exporter.get_finished_spans()[0]
    assert span.attributes[CACHE_READ_ATTR] == 990


def test_generate_stream_sets_cache_read_tokens():
    """Streamed generate reports the cache-read count from the final chunk."""
    tracer, exporter = _tracer_and_exporter()
    traced = _wrapper(tracer, generate)(
        lambda *_args, **_kwargs: _stream(
            [{"response": "hi", "done": False}, _generate_stop_chunk()]
        ),
        object(),
        [],
        {"stream": True, "json": {"model": "llama3.2", "prompt": "ping"}},
    )

    list(traced)

    span = exporter.get_finished_spans()[0]
    assert span.attributes[CACHE_READ_ATTR] == 990
