"""Tests for gen_ai.usage.cost.currency attribute (Issue #1666)."""

import time
from unittest.mock import MagicMock

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.utils import (
    process_audio_response,
    process_chat_response,
    process_embedding_response,
    process_image_response,
    process_response_response,
    process_transcription_response,
)
from openlit.semcov import SemanticConvention


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-openai-cost-currency"), exporter


def _metrics_dict():
    return {
        "genai_client_usage_tokens": MagicMock(),
        "genai_client_operation_duration": MagicMock(),
        "genai_client_time_to_first_chunk": MagicMock(),
        "genai_client_time_per_output_chunk": MagicMock(),
        "genai_server_tbt": MagicMock(),
        "genai_server_ttft": MagicMock(),
        "genai_server_request_duration": MagicMock(),
        "genai_cost": MagicMock(),
    }


def test_openai_chat_cost_currency_attribute():
    """Verify that OpenAI chat response emits gen_ai.usage.cost.currency as USD."""
    tracer, exporter = _tracer_and_exporter()
    metrics = _metrics_dict()
    response = {
        "id": "chatcmpl_test",
        "model": "gpt-4o",
        "choices": [
            {
                "message": {"role": "assistant", "content": "Hello!"},
                "finish_reason": "stop",
            }
        ],
        "usage": {
            "prompt_tokens": 10,
            "completion_tokens": 5,
            "total_tokens": 15,
        },
    }
    with tracer.start_as_current_span("chat test") as span:
        process_chat_response(
            response,
            request_model="gpt-4o",
            pricing_info={"chat": {"gpt-4o": {"prompt": 0.005, "completion": 0.015}}},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=time.time(),
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
            model="gpt-4o",
            messages=[{"role": "user", "content": "hi"}],
        )

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_COST in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST_CURRENCY in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST_CURRENCY] == "USD"
    assert attrs["gen_ai.usage.cost.currency"] == "USD"


def test_openai_response_cost_currency_attribute():
    """Verify that OpenAI responses API response emits gen_ai.usage.cost.currency as USD."""
    tracer, exporter = _tracer_and_exporter()
    metrics = _metrics_dict()
    response = {
        "id": "resp_test",
        "model": "gpt-4o",
        "output": [
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "Hello from responses!"}],
            }
        ],
        "usage": {
            "input_tokens": 10,
            "output_tokens": 5,
            "total_tokens": 15,
        },
    }
    with tracer.start_as_current_span("responses test") as span:
        process_response_response(
            response,
            request_model="gpt-4o",
            pricing_info={"chat": {"gpt-4o": {"prompt": 0.005, "completion": 0.015}}},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=time.time(),
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
            model="gpt-4o",
            input="hi",
        )

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_COST in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST_CURRENCY in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST_CURRENCY] == "USD"
    assert attrs["gen_ai.usage.cost.currency"] == "USD"


def test_openai_embedding_cost_currency_attribute():
    """Verify that OpenAI embedding response emits gen_ai.usage.cost.currency as USD."""
    tracer, exporter = _tracer_and_exporter()
    metrics = _metrics_dict()
    response = {
        "object": "list",
        "data": [{"object": "embedding", "embedding": [0.1, 0.2, 0.3], "index": 0}],
        "model": "text-embedding-3-small",
        "usage": {"prompt_tokens": 8, "total_tokens": 8},
    }
    with tracer.start_as_current_span("embedding test") as span:
        process_embedding_response(
            response,
            request_model="text-embedding-3-small",
            pricing_info={"embeddings": {"text-embedding-3-small": {"prompt": 0.00002}}},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=time.time(),
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
            input=["test input"],
        )

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_COST in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST_CURRENCY in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST_CURRENCY] == "USD"
    assert attrs["gen_ai.usage.cost.currency"] == "USD"


def test_openai_image_cost_currency_attribute():
    """Verify that OpenAI image response emits gen_ai.usage.cost.currency as USD."""
    tracer, exporter = _tracer_and_exporter()
    metrics = _metrics_dict()
    response = {
        "created": 1234567890,
        "data": [{"url": "https://example.com/image.png"}],
    }
    with tracer.start_as_current_span("image test") as span:
        process_image_response(
            response,
            request_model="dall-e-3",
            pricing_info={"images": {"dall-e-3": {"standard": {"1024x1024": 0.04}}}},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=time.time(),
            end_time=time.time() + 1.0,
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
            prompt="a cute dog",
            size="1024x1024",
            quality="standard",
        )

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_COST in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST_CURRENCY in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST_CURRENCY] == "USD"
    assert attrs["gen_ai.usage.cost.currency"] == "USD"


def test_openai_audio_cost_currency_attribute():
    """Verify that OpenAI audio/speech response emits gen_ai.usage.cost.currency as USD."""
    tracer, exporter = _tracer_and_exporter()
    metrics = _metrics_dict()
    response = b"fake audio data"
    with tracer.start_as_current_span("audio speech test") as span:
        now = time.time()
        process_audio_response(
            response,
            request_model="tts-1",
            pricing_info={"audio": {"tts-1": 0.015}},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=now,
            end_time=now + 1.0,
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
            input="Hello world",
            voice="alloy",
        )

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_COST in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST_CURRENCY in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST_CURRENCY] == "USD"
    assert attrs["gen_ai.usage.cost.currency"] == "USD"


@pytest.mark.parametrize(
    "fields, expected_duration",
    [
        ({}, None),
        ({"usage": {"type": "duration", "seconds": 12.5}}, 12.5),
        ({"duration": 3.75, "usage": {"type": "duration", "seconds": 4}}, 3.75),
        ({"usage": {"type": "tokens", "input_tokens": 8, "output_tokens": 3}}, None),
    ],
)
def test_openai_transcription_cost_currency_attribute(fields, expected_duration):
    """Check the duration and USD cost of transcription spans and metrics."""
    tracer, exporter = _tracer_and_exporter()
    metrics = _metrics_dict()
    response = {"text": "Hello world transcription", **fields}
    with tracer.start_as_current_span("transcription test") as span:
        now = time.time()
        process_transcription_response(
            response,
            request_model="whisper-1",
            pricing_info={"audio": {"whisper-1": 0.006}},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=now,
            end_time=now + 1.0,
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
        )

    attrs = exporter.get_finished_spans()[0].attributes
    assert SemanticConvention.GEN_AI_USAGE_COST in attrs
    assert SemanticConvention.GEN_AI_USAGE_COST_CURRENCY in attrs
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST_CURRENCY] == "USD"
    assert attrs["gen_ai.usage.cost.currency"] == "USD"
    assert attrs.get(SemanticConvention.GEN_AI_RESPONSE_AUDIO_DURATION) == expected_duration
    expected_cost = (expected_duration or 0) * 0.006
    assert attrs[SemanticConvention.GEN_AI_USAGE_COST] == expected_cost
    assert metrics["genai_cost"].record.call_args.args[0] == expected_cost
