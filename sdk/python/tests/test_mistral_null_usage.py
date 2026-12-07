"""Regression tests: Mistral responses whose ``usage`` is null.

``response_dict.get("usage", {})`` returns ``None`` when the key is present but
null (the default only applies to a missing key), so the following ``.get``
raised ``AttributeError`` and the span ended as ERROR with no telemetry.
"""

import time
import types

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from openlit._config import OpenlitConfig
from openlit.instrumentation.mistral.utils import (
    process_chat_response,
    process_chunk,
    process_embedding_response,
)
from openlit.semcov import SemanticConvention

_RESPONSE_TEXT = "pong"


def _span_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-mistral-null-usage").start_span("test"), exporter


def _kwargs():
    return {
        "request_model": "mistral-small-latest",
        "pricing_info": None,
        "server_port": 443,
        "server_address": "api.mistral.ai",
        "environment": "default",
        "application_name": "test",
        "metrics": None,
        "start_time": time.time(),
        "disable_metrics": True,
    }


def _chat_response(usage=None):
    return {
        "id": "chatcmpl-mistral",
        "model": "mistral-small-latest",
        "choices": [
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": _RESPONSE_TEXT},
            }
        ],
        "usage": usage,
    }


def test_chat_response_with_null_usage_keeps_span():
    span, exporter = _span_and_exporter()

    process_chat_response(
        _chat_response(),
        "mistral-small-latest",
        {},
        443,
        "api.mistral.ai",
        "test-env",
        "test-app",
        None,
        time.time(),
        span,
        capture_message_content=True,
        disable_metrics=True,
        version="test-version",
    )
    span.end()

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    assert spans[0].status.status_code == StatusCode.OK
    attrs = spans[0].attributes
    assert _RESPONSE_TEXT in attrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES]
    assert attrs[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 0
    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 0


def test_chat_response_with_null_token_details_keeps_span():
    span, exporter = _span_and_exporter()

    process_chat_response(
        _chat_response(
            usage={
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "prompt_tokens_details": None,
            }
        ),
        "mistral-small-latest",
        {},
        443,
        "api.mistral.ai",
        "test-env",
        "test-app",
        None,
        time.time(),
        span,
        disable_metrics=True,
        version="test-version",
    )
    span.end()

    spans = exporter.get_finished_spans()
    assert spans[0].status.status_code == StatusCode.OK
    assert spans[0].attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 10


def test_stream_chunk_with_null_token_details_keeps_scope():
    scope = types.SimpleNamespace(
        _timestamps=[],
        _start_time=time.time(),
        _llmresponse="",
        _tools=None,
        _input_tokens=0,
        _output_tokens=0,
        _cache_read_input_tokens=0,
        _cache_creation_input_tokens=0,
        _response_id=None,
        _response_model=None,
        _finish_reason="",
        _end_time=None,
    )

    process_chunk(
        scope,
        {
            "data": {
                "id": "chatcmpl-mistral",
                "model": "mistral-small-latest",
                "choices": [],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 5,
                    "input_tokens_details": None,
                },
            }
        },
    )

    assert scope._input_tokens == 10
    assert scope._cache_read_input_tokens == 0


def test_embedding_response_with_null_usage_keeps_span():
    span, exporter = _span_and_exporter()

    process_embedding_response(
        {
            "id": "embd-mistral",
            "model": "mistral-embed",
            "data": [{"embedding": [0.1, 0.2]}],
            "usage": None,
        },
        "mistral-embed",
        {},
        443,
        "api.mistral.ai",
        "test-env",
        "test-app",
        None,
        time.time(),
        span,
        disable_metrics=True,
        version="test-version",
    )
    span.end()

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    assert spans[0].status.status_code == StatusCode.OK
    assert spans[0].attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 0


def test_chat_response_with_valid_usage_still_records_tokens():
    span, exporter = _span_and_exporter()

    process_chat_response(
        _chat_response(
            usage={"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        ),
        "mistral-small-latest",
        {},
        443,
        "api.mistral.ai",
        "test-env",
        "test-app",
        None,
        time.time(),
        span,
        disable_metrics=True,
        version="test-version",
    )
    span.end()

    attrs = exporter.get_finished_spans()[0].attributes
    assert attrs[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 10
    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 5
