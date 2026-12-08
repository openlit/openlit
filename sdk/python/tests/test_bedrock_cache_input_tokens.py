# pylint: disable=protected-access, too-few-public-methods
"""Bedrock ``inputTokens`` excludes cache tokens; telemetry must include them."""

from unittest.mock import MagicMock

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
from openlit.instrumentation.bedrock.bedrock import converse_stream
from openlit.instrumentation.bedrock.utils import process_chat_response
from openlit.semcov import SemanticConvention

MODEL = "anthropic.claude-3-5-sonnet-20241022-v2:0"
USAGE = {
    "inputTokens": 10,
    "outputTokens": 5,
    "cacheReadInputTokens": 100,
    "cacheWriteInputTokens": 20,
}


def _run_converse(tracer, metrics, event_provider):
    with tracer.start_span("chat") as span:
        process_chat_response(
            response={
                "output": {"message": {"content": [{"text": "hi"}]}},
                "usage": USAGE,
                "stopReason": "end_turn",
            },
            request_model=MODEL,
            pricing_info={},
            server_port=443,
            server_address="bedrock",
            environment="test",
            application_name="test",
            metrics=metrics,
            start_time=0,
            span=span,
            capture_message_content=False,
            disable_metrics=False,
            version="test",
            llm_config={},
            event_provider=event_provider,
            messages=[],
            modelId=MODEL,
        )


def _run_converse_stream(tracer, metrics, event_provider):
    events = [
        {"contentBlockDelta": {"delta": {"text": "hi"}}},
        {"messageStop": {"stopReason": "end_turn"}},
        {"metadata": {"usage": USAGE}},
    ]
    wrapper = converse_stream(
        version="test",
        environment="test",
        application_name="test",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=metrics,
        disable_metrics=False,
        event_provider=event_provider,
    )
    raw = MagicMock()
    raw.converse_stream.return_value = {"stream": events}
    client = wrapper(
        lambda *args, **kwargs: raw, None, (), {"service_name": "bedrock-runtime"}
    )
    list(client.converse_stream(modelId=MODEL)["stream"])


@pytest.mark.parametrize("run", [_run_converse, _run_converse_stream])
def test_input_tokens_include_cache_read_and_write(run):
    """Span, event and metric report 10 + 100 + 20 input tokens."""

    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    metrics = MagicMock()
    instruments = {}
    metrics.__getitem__.side_effect = lambda key: instruments.setdefault(
        key, MagicMock()
    )
    event_provider = MagicMock()

    run(provider.get_tracer(__name__), metrics, event_provider)

    attributes = exporter.get_finished_spans()[0].attributes
    assert attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 130
    assert attributes[SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE] == 135
    assert attributes[SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] == 100

    event = event_provider.emit.call_args[0][0]
    assert event.attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS] == 130

    token_records = instruments["genai_client_usage_tokens"].record.call_args_list
    assert [call[0][0] for call in token_records] == [130, 5]
