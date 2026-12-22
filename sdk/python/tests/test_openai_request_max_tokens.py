"""The chat span must record the completion limit the caller actually sent.

``set_openai_request_params`` already falls back from ``max_tokens`` to the
Responses API ``max_output_tokens`` and the reasoning-model
``max_completion_tokens`` for failed calls; successful calls go through
``common_chat_logic`` and must report the same effective limit.
"""

import time

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.utils import process_chat_response
from openlit.semcov import SemanticConvention


def _span_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer("test-openai-request-max-tokens")
    return tracer.start_span("chat o3-mini"), exporter


def _response():
    return {
        "id": "chatcmpl-max",
        "model": "o3-mini",
        "choices": [
            {
                "message": {"role": "assistant", "content": "hi"},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 1, "completion_tokens": 2},
    }


def _record(span, **kwargs):
    process_chat_response(
        _response(),
        request_model="o3-mini",
        pricing_info={},
        server_port=443,
        server_address="api.openai.com",
        environment="test-env",
        application_name="test-app",
        metrics=None,
        start_time=time.time(),
        span=span,
        capture_message_content=False,
        disable_metrics=True,
        version="test-version",
        model="o3-mini",
        **kwargs,
    )
    span.end()
    return span


def _max_tokens_attribute(**kwargs):
    span, exporter = _span_and_exporter()
    _record(span, **kwargs)
    return exporter.get_finished_spans()[0].attributes.get(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS
    )


def test_max_completion_tokens_reaches_the_span():
    """max_completion_tokens is recorded as gen_ai.request.max_tokens."""
    assert _max_tokens_attribute(max_completion_tokens=256) == 256


def test_max_output_tokens_reaches_the_span():
    """max_output_tokens is recorded as gen_ai.request.max_tokens."""
    assert _max_tokens_attribute(max_output_tokens=512) == 512


def test_max_tokens_wins_over_the_aliases():
    """An explicit max_tokens takes precedence over both aliases."""
    assert (
        _max_tokens_attribute(
            max_tokens=128, max_output_tokens=512, max_completion_tokens=256
        )
        == 128
    )
