"""Regression tests for non-streaming Responses function calls (issue #2370)."""

import json
import time
from unittest.mock import MagicMock

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai.utils import process_response_response
from openlit.semcov import SemanticConvention


def _run_response(output):
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = tracer_provider.get_tracer("test-openai-responses-function-calls")
    metrics = {
        "genai_client_usage_tokens": MagicMock(),
        "genai_client_operation_duration": MagicMock(),
        "genai_client_time_to_first_chunk": MagicMock(),
        "genai_client_time_per_output_chunk": MagicMock(),
        "genai_server_tbt": MagicMock(),
        "genai_server_ttft": MagicMock(),
        "genai_server_request_duration": MagicMock(),
        "genai_cost": MagicMock(),
    }
    response = {
        "id": "resp_function_calls",
        "model": "gpt-4o",
        "output": output,
        "status": "completed",
        "usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3},
    }
    with tracer.start_as_current_span("responses function calls") as span:
        process_response_response(
            response,
            request_model="gpt-4o",
            pricing_info={},
            server_port=443,
            server_address="api.openai.com",
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            start_time=time.time(),
            span=span,
            capture_message_content=True,
            disable_metrics=False,
            version="test-version",
            model="gpt-4o",
            input="hello",
        )
    return exporter.get_finished_spans()[0].attributes


def _function_call(item_id, call_id, name):
    return {
        "type": "function_call",
        "id": item_id,
        "call_id": call_id,
        "name": name,
        "arguments": '{"city":"Paris"}',
        "status": "completed",
    }


def test_non_streaming_responses_keeps_parallel_function_calls():
    """Record every function call returned in one non-streaming response."""
    attrs = _run_response(
        [
            _function_call("fc_1", "call_1", "weather"),
            _function_call("fc_2", "call_2", "calendar"),
        ]
    )

    assert attrs[SemanticConvention.GEN_AI_TOOL_CALL_ID] == "call_1, call_2"
    output_messages = json.loads(attrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES])
    assert [part["id"] for part in output_messages[0]["parts"]] == ["fc_1", "fc_2"]


def test_non_streaming_responses_keeps_message_before_function_call():
    """Keep message content when a function call follows it in the output."""
    attrs = _run_response(
        [
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "I will check that."}],
            },
            _function_call("fc_1", "call_1", "weather"),
        ]
    )

    assert attrs[SemanticConvention.GEN_AI_TOOL_CALL_ID] == "call_1"
    output_messages = json.loads(attrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES])
    assert output_messages[0]["parts"][0] == {
        "type": "text",
        "content": "I will check that.",
    }
    assert output_messages[0]["parts"][1]["id"] == "fc_1"


def test_non_streaming_responses_preserves_function_call_before_message_order():
    """Keep the provider order when a function call precedes a message."""
    attrs = _run_response(
        [
            _function_call("fc_1", "call_1", "weather"),
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "output_text", "text": "I found it."}],
            },
        ]
    )

    output_messages = json.loads(attrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES])
    assert [part["type"] for part in output_messages[0]["parts"]] == [
        "tool_call",
        "text",
    ]
    assert output_messages[0]["parts"][0]["id"] == "fc_1"
