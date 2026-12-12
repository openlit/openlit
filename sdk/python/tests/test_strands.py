"""
Tests for Strands Agents Instrumentation.

Verifies:
- Clean module import without ImportError (regression test for issue #2202)
- Re-export of truncate_content and truncate_message_content in strands.utils
- StrandsSpanProcessor lifecycle and span enrichment
- Message content truncation with OpenlitConfig.max_content_length
- Tool execution argument and result handling
- StrandsInstrumentor instrumentation and uninstrumentation
"""

import json
from unittest.mock import MagicMock

import pytest
from opentelemetry.sdk.trace import TracerProvider, ReadableSpan
from opentelemetry.trace import SpanContext, TraceFlags

from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention
from openlit.instrumentation.strands.processor import StrandsSpanProcessor
from openlit.instrumentation.strands.utils import (
    truncate_content,
    truncate_message_content,
    infer_server_address,
    infer_provider_name,
)
from openlit.instrumentation.strands import StrandsInstrumentor


class MockEvent:
    def __init__(self, name, attributes):
        self.name = name
        self.attributes = attributes


def test_strands_imports_and_helpers():
    """Verify truncate_content and truncate_message_content are properly exposed."""
    assert callable(truncate_content)
    assert callable(truncate_message_content)

    # Test basic truncation
    original_limit = getattr(OpenlitConfig, "max_content_length", None)
    try:
        OpenlitConfig.max_content_length = 10
        assert truncate_content("Hello World Long Text") == "Hello Worl..."
        assert truncate_content("Short") == "Short"

        msgs = [{"role": "user", "parts": [{"type": "text", "content": "123456789012345"}]}]
        truncated = truncate_message_content(msgs)
        assert truncated[0]["parts"][0]["content"] == "1234567890..."
    finally:
        OpenlitConfig.max_content_length = original_limit


def test_infer_provider_and_server():
    """Verify provider and server inference from model names."""
    assert infer_provider_name("gpt-4o") == "openai"
    assert infer_provider_name("claude-3-5-sonnet") == "anthropic"
    assert infer_provider_name("anthropic.claude-v2") == "aws.bedrock"
    assert infer_server_address("gpt-4o") == ("api.openai.com", 443)
    assert infer_server_address("claude-3-5-sonnet") == ("api.anthropic.com", 443)


def test_strands_span_processor_enrichment():
    """Verify StrandsSpanProcessor enriches spans with OpenLIT semantic conventions."""
    processor = StrandsSpanProcessor(
        version="0.1.0",
        environment="test-env",
        application_name="test-app",
        capture_message_content=True,
        metrics={},
        disable_metrics=True,
    )

    span = MagicMock(spec=ReadableSpan)
    span.instrumentation_scope.name = "strands.telemetry.tracer"
    span.context = SpanContext(
        trace_id=0x1234567890abcdef1234567890abcdef,
        span_id=0x1234567890abcdef,
        is_remote=False,
        trace_flags=TraceFlags(0x01),
    )
    span.attributes = {
        "gen_ai.system": "strands-agents",
        "gen_ai.operation.name": "chat",
        "gen_ai.agent.name": "researcher",
        "gen_ai.usage.cache_read_input_tokens": 100,
        "gen_ai.usage.cache_write_input_tokens": 50,
    }
    span._attributes = dict(span.attributes)
    span.events = []

    # Test on_start
    processor.on_start(span)

    # Test on_end
    processor.on_end(span)

    attrs = span._attributes
    assert attrs[SemanticConvention.GEN_AI_PROVIDER_NAME] == SemanticConvention.GEN_AI_SYSTEM_STRANDS
    assert attrs[SemanticConvention.GEN_AI_AGENT_ID].startswith("researcher-")
    assert attrs[SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] == 100
    assert attrs[SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS] == 50


def test_strands_content_truncation_chat_and_tools():
    """Verify message truncation in StrandsSpanProcessor when max_content_length is set."""
    processor = StrandsSpanProcessor(
        version="0.1.0",
        environment="test-env",
        application_name="test-app",
        capture_message_content=True,
        metrics={},
        disable_metrics=True,
    )

    original_limit = getattr(OpenlitConfig, "max_content_length", None)
    try:
        OpenlitConfig.max_content_length = 8

        # 1. Chat span with user and assistant messages
        chat_span = MagicMock(spec=ReadableSpan)
        chat_span.instrumentation_scope.name = "strands.telemetry.tracer"
        chat_span.context = SpanContext(0x1111, 0x2222, False, TraceFlags(0x01))
        chat_span.attributes = {
            "gen_ai.system": "strands-agents",
            "gen_ai.operation.name": "chat",
        }
        chat_span._attributes = dict(chat_span.attributes)
        chat_span.events = [
            MockEvent("gen_ai.user.message", {"content": "This is a very long prompt message"}),
            MockEvent("gen_ai.system.message", {"content": "System instruction text"}),
        ]

        processor.on_end(chat_span)
        attrs = chat_span._attributes

        assert SemanticConvention.GEN_AI_INPUT_MESSAGES in attrs
        input_data = json.loads(attrs[SemanticConvention.GEN_AI_INPUT_MESSAGES])
        assert input_data[0]["parts"][0]["content"] == "This is ..."

        assert SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS in attrs
        assert attrs[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] == "System i..."

        # 2. Tool execution span
        tool_span = MagicMock(spec=ReadableSpan)
        tool_span.instrumentation_scope.name = "strands.telemetry.tracer"
        tool_span.context = SpanContext(0x3333, 0x4444, False, TraceFlags(0x01))
        tool_span.attributes = {
            "gen_ai.system": "strands-agents",
            "gen_ai.operation.name": "execute_tool",
        }
        tool_span._attributes = dict(tool_span.attributes)
        tool_span.events = [
            MockEvent(
                "gen_ai.tool.message",
                {
                    "content": json.dumps({"query": "detailed search term across indices"}),
                    "id": "tool-call-1",
                },
            )
        ]

        processor.on_end(tool_span)
        tool_attrs = tool_span._attributes
        assert SemanticConvention.GEN_AI_TOOL_CALL_ARGUMENTS in tool_attrs
        assert len(tool_attrs[SemanticConvention.GEN_AI_TOOL_CALL_ARGUMENTS]) <= 8 + 3
    finally:
        OpenlitConfig.max_content_length = original_limit


def test_strands_instrumentor_lifecycle():
    """Verify StrandsInstrumentor can instrument and uninstrument cleanly."""
    instrumentor = StrandsInstrumentor()
    assert instrumentor.instrumentation_dependencies() == ("strands-agents >= 0.1.0",)

    provider = TracerProvider()

    # Test instrument
    instrumentor._instrument(
        tracer_provider=provider,
        environment="production",
        application_name="agent-service",
        capture_message_content=True,
    )
    assert instrumentor._processor is not None

    # Test uninstrument
    instrumentor._uninstrument()
    assert instrumentor._processor is None
