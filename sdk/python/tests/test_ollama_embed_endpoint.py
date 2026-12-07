"""Ollama ``embed()`` (``/api/embed``) is instrumented like the older ``embeddings()`` call."""

import asyncio
from types import SimpleNamespace

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.ollama import (
    _dispatch,
    _dispatch_async,
    async_ollama as async_mod,
    ollama as sync_mod,
)


@pytest.fixture(name="exporter")
def _exporter(monkeypatch):
    OpenlitConfig()
    monkeypatch.setattr(OpenlitConfig, "custom_metrics_attributes", {})
    monkeypatch.setattr(OpenlitConfig, "custom_span_attributes", {})
    return InMemorySpanExporter()


def _run(exporter, path, body, *, is_async):
    """Send ``body`` to ``path`` through the real dispatcher and return the finished spans."""
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = tracer_provider.get_tracer(__name__)
    common = {
        "version": "test-version",
        "environment": "test-env",
        "application_name": "test-app",
        "tracer": tracer,
        "pricing_info": {},
        "capture_message_content": True,
        "metrics": None,
        "disable_metrics": True,
    }
    response = {"model": "nomic-embed-text", "embeddings": [[0.1, 0.2]], "prompt_eval_count": 3}
    calls = []

    def provider_call(*args, **kwargs):
        calls.append(args)
        return response

    async def async_provider_call(*args, **kwargs):
        return provider_call(*args, **kwargs)

    instance = SimpleNamespace(_client=SimpleNamespace(base_url="http://ollama.test:11434"))
    args = (SimpleNamespace(), "POST", path)
    kwargs = {"json": body}
    if is_async:
        dispatch = _dispatch_async(
            async_mod.async_chat(**common),
            async_mod.async_generate(**common),
            async_mod.async_embeddings(**common),
        )
        result = asyncio.run(dispatch(async_provider_call, instance, args, kwargs))
    else:
        dispatch = _dispatch(
            sync_mod.chat(**common), sync_mod.generate(**common), sync_mod.embeddings(**common)
        )
        result = dispatch(provider_call, instance, args, kwargs)
    assert result is response
    assert len(calls) == 1
    return exporter.get_finished_spans()


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_embed_endpoint_records_span_with_input(exporter, is_async):
    """``/api/embed`` sends ``input``; the span carries the model, operation and input."""
    spans = _run(
        exporter,
        "/api/embed",
        {"model": "nomic-embed-text", "input": ["alpha", "beta"]},
        is_async=is_async,
    )
    assert len(spans) == 1
    assert spans[0].name == "embeddings nomic-embed-text"
    attributes = spans[0].attributes
    assert attributes["gen_ai.operation.name"] == "embeddings"
    assert attributes["gen_ai.request.model"] == "nomic-embed-text"
    # tokens are counted per batch item ("alpha" -> 3, "beta" -> 2), not from the list's repr
    assert attributes["gen_ai.usage.input_tokens"] == 5
    assert list(attributes["gen_ai.input.messages"]) == ["alpha", "beta"]


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_embed_endpoint_accepts_string_input(exporter, is_async):
    """A single string ``input`` is recorded as well."""
    spans = _run(
        exporter, "/api/embed", {"model": "nomic-embed-text", "input": "alpha"}, is_async=is_async
    )
    assert len(spans) == 1
    assert spans[0].attributes["gen_ai.input.messages"] == "alpha"
    assert spans[0].attributes["gen_ai.usage.input_tokens"] == 3


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_legacy_embeddings_endpoint_still_recorded(exporter, is_async):
    """``/api/embeddings`` with ``prompt`` keeps working, and its model comes from the JSON body."""
    spans = _run(
        exporter,
        "/api/embeddings",
        {"model": "nomic-embed-text", "prompt": "alpha"},
        is_async=is_async,
    )
    assert len(spans) == 1
    assert spans[0].name == "embeddings nomic-embed-text"
    assert "alpha" in str(spans[0].attributes["gen_ai.input.messages"])


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_unrelated_endpoint_is_not_instrumented(exporter, is_async):
    """Other paths still pass through without a span."""
    assert _run(exporter, "/api/tags", {}, is_async=is_async) == ()
