"""Ollama's output limit option is ``num_predict``; it is the requested max tokens."""

from types import SimpleNamespace

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.ollama import ollama as sync_mod
from openlit.instrumentation.ollama import utils


@pytest.mark.parametrize("operation", ["chat", "generate"])
@pytest.mark.parametrize(
    "options, expected",
    [({"num_predict": 100}, 100), ({"max_tokens": 50}, 50)],
)
def test_num_predict_is_recorded_as_max_tokens(
    monkeypatch, operation, options, expected
):
    """The span and the inference event both carry the requested limit."""
    OpenlitConfig()
    monkeypatch.setattr(OpenlitConfig, "custom_span_attributes", {})
    events = []
    monkeypatch.setattr(utils, "otel_event", lambda **kw: events.append(kw))
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))

    response = {"model": "llama3.2", "done": True, "done_reason": "stop"}
    json_body = {"model": "llama3.2", "options": options}
    if operation == "chat":
        response["message"] = {"role": "assistant", "content": "Hello"}
        json_body["messages"] = [{"role": "user", "content": "hi"}]
    else:
        response["response"] = "Hello"
        json_body["prompt"] = "hi"

    wrapper = getattr(sync_mod, operation)(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer_provider.get_tracer(__name__),
        pricing_info={},
        capture_message_content=True,
        metrics=None,
        disable_metrics=True,
        event_provider=SimpleNamespace(emit=lambda event: None),
    )
    instance = SimpleNamespace(
        _client=SimpleNamespace(base_url="http://ollama.test:11434")
    )
    wrapper(lambda *a, **kw: response, instance, (), {"json": json_body})

    (span,) = exporter.get_finished_spans()
    assert span.attributes["gen_ai.request.max_tokens"] == expected
    assert events[-1]["attributes"]["gen_ai.request.max_tokens"] == expected
    tracer_provider.shutdown()
