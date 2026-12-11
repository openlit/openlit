# pylint: disable=protected-access, missing-function-docstring
"""Regression tests: the Strands span processor must import, and it must
copy message content from span events to span attributes.

``openlit.instrumentation.strands.processor`` imported ``truncate_content``
and ``truncate_message_content`` from the Strands ``utils`` module, which
does not define them. The import failed, so ``StrandsInstrumentor`` could not
be loaded and Strands spans got no OpenLIT enrichment. These tests drive the
processor with spans from a real OpenTelemetry tracer, so neither the
strands-agents package nor an API key is needed.
"""

import json

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
from openlit.instrumentation.strands.processor import StrandsSpanProcessor
from openlit.semcov import SemanticConvention

STRANDS_SCOPE = "strands.telemetry.tracer"
LONG_TEXT = "x" * 50


@pytest.fixture(name="max_content_length")
def fixture_max_content_length():
    previous = getattr(OpenlitConfig, "max_content_length", None)
    OpenlitConfig.max_content_length = 10
    yield 10
    OpenlitConfig.max_content_length = previous


def _tracer_and_exporter():
    processor = StrandsSpanProcessor(
        version="test",
        environment="test",
        application_name="test-app",
        capture_message_content=True,
        metrics=None,
        disable_metrics=True,
    )
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    # The Strands processor enriches the span in on_end, so it must run
    # before the exporting processor.
    provider.add_span_processor(processor)
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider.get_tracer(STRANDS_SCOPE), exporter


def test_strands_instrumentor_imports():
    # pylint: disable=import-outside-toplevel
    from openlit.instrumentation.strands import StrandsInstrumentor

    assert StrandsInstrumentor().instrumentation_dependencies()


def test_chat_span_messages_are_truncated(max_content_length):
    tracer, exporter = _tracer_and_exporter()

    with tracer.start_as_current_span("chat") as span:
        span.set_attribute("gen_ai.operation.name", "chat")
        span.add_event(
            "gen_ai.user.message",
            {"content": json.dumps([{"text": LONG_TEXT}])},
        )
        span.add_event(
            "gen_ai.choice",
            {"message": json.dumps([{"text": LONG_TEXT}]), "finish_reason": "end_turn"},
        )

    (finished,) = exporter.get_finished_spans()
    attrs = finished.attributes
    truncated = LONG_TEXT[:max_content_length] + "..."

    input_messages = json.loads(attrs[SemanticConvention.GEN_AI_INPUT_MESSAGES])
    assert input_messages == [
        {"role": "user", "parts": [{"type": "text", "content": truncated}]}
    ]
    output_messages = json.loads(attrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES])
    assert output_messages[0]["parts"] == [{"type": "text", "content": truncated}]


@pytest.mark.usefixtures("max_content_length")
def test_tool_span_arguments_and_result_are_truncated():
    tracer, exporter = _tracer_and_exporter()

    with tracer.start_as_current_span("execute_tool") as span:
        span.set_attribute("gen_ai.operation.name", "execute_tool")
        span.set_attribute("gen_ai.tool.name", "lookup")
        span.add_event(
            "gen_ai.tool.message",
            {"content": json.dumps({"query": LONG_TEXT}), "id": "tool-1"},
        )
        span.add_event("gen_ai.choice", {"message": json.dumps([{"text": "ok"}])})

    (finished,) = exporter.get_finished_spans()
    attrs = finished.attributes

    # Both values are cut to the first 10 characters.
    assert attrs[SemanticConvention.GEN_AI_TOOL_CALL_ARGUMENTS] == '{"query": ...'
    assert attrs[SemanticConvention.GEN_AI_TOOL_CALL_RESULT] == '[{"role": ...'
    assert attrs[SemanticConvention.GEN_AI_TOOL_TYPE] == "function"
    assert attrs[SemanticConvention.GEN_AI_TOOL_CALL_ID] == "tool-1"
