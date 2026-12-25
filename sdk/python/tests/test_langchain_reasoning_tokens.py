"""Invariant tests for LangChain reasoning token telemetry (#1537).

LangChain's normalized usage reports reasoning as a breakdown of
``output_tokens``, so reasoning tokens are a subset of the output total and
must never be added on top of ``gen_ai.client.token.usage``. The callback
uses the normalized output_token_details.reasoning field when present.
"""

import time
from importlib.util import find_spec
from types import SimpleNamespace
from unittest.mock import MagicMock
from uuid import uuid4

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
from openlit.instrumentation.langchain import _create_callback_handler_class
from openlit.instrumentation.langchain.utils import common_chat_logic
from openlit.semcov import SemanticConvention


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-langchain-reasoning-tokens"), exporter


def _metrics_dict():
    """MagicMock metric instruments mirroring openlit.otel.metrics.build_metrics()."""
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


def _callback_scope(span, **extra):
    """Mirrors the scope OpenLITCallbackHandler builds before common_chat_logic."""
    now = time.time()
    return SimpleNamespace(
        _span=span,
        _kwargs={},
        _model_parameters={},
        _start_time=now,
        _end_time=now,
        _server_address="api.openai.com",
        _server_port=443,
        _response_model="o3-mini",
        _response_id="chatcmpl_o3",
        _llmresponse="The answer is 42.",
        _finish_reason="stop",
        _tools=None,
        _input_tokens=10,
        _output_tokens=1000,
        _cache_read_input_tokens=0,
        _cache_creation_input_tokens=0,
        _timestamps=[],
        _tbt=0,
        _ttft=0,
        _request_model="o3-mini",
        _input_messages_raw=None,
        _prompts=["think step by step"],
        _system_instructions=None,
        _tool_definitions=None,
        _provider="openai",
        **extra,
    )


def _run_common_chat_logic(metrics, **extra):
    tracer, exporter = _tracer_and_exporter()
    with tracer.start_as_current_span("chat o3-mini") as span:
        common_chat_logic(
            _callback_scope(span, **extra),
            pricing_info={},
            environment="test-env",
            application_name="test-app",
            metrics=metrics,
            capture_message_content=False,
            disable_metrics=False,
            version="test-version",
            is_stream=False,
        )
    return exporter.get_finished_spans()[0].attributes


def test_reasoning_tokens_are_subset_of_output():
    """prompt 10 / output 1000 / reasoning 700: token usage is 1010, not 1710."""
    metrics = _metrics_dict()
    attrs = _run_common_chat_logic(metrics, _reasoning_tokens=700)

    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == 1000
    assert attrs[SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE] == 1010
    assert attrs[SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS] == 700
    assert attrs[SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS] == 700
    assert (
        attrs[SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED] is True
    )
    assert attrs[SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS] == 300
    assert all(value not in (1700, 1710) for value in attrs.values())
    for call in metrics["genai_client_usage_tokens"].record.call_args_list:
        assert call.args[0] not in (1700, 1710)


def test_callback_scope_without_reasoning_tokens_emits_no_reasoning_attrs():
    """Without usage metadata, the callback has no reasoning data to report."""
    attrs = _run_common_chat_logic(_metrics_dict())

    assert attrs[SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE] == 1010
    assert SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS not in attrs
    assert SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED not in attrs
    assert SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS not in attrs
    assert SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS not in attrs


@pytest.mark.parametrize(
    ("reasoning", "candidates", "output"),
    [
        (700, 1, 1000),
        (0, 1, 1000),
        (None, 1, 1000),
        (1000, 1, 1000),
        (1001, 1, 1000),
        (700, 2, 1000),
        (700, 1, 1500),
        (700, 1, 0),
    ],
)
def test_callback_records_normalized_reasoning_usage(reasoning, candidates, output):
    """Report LangChain reasoning as a subset, including a measured zero."""
    if find_spec("langchain_core") is None:
        pytest.skip("langchain-core not installed")
    from langchain_core import messages, outputs
    tracer, exporter = _tracer_and_exporter()
    handler = _create_callback_handler_class(
        tracer, "test-version", "test-env", "test-app", {}, False, None, True
    )()
    run_id = uuid4()
    handler.on_chat_model_start(
        {"id": ["langchain", "chat_models", "openai", "ChatOpenAI"]},
        [[messages.HumanMessage(content="hello")]],
        run_id=run_id,
        invocation_params={"model_name": "o3-mini"},
    )
    usage = {"input_tokens": 10, "output_tokens": 1000, "total_tokens": 1010}
    if reasoning is not None:
        usage["output_token_details"] = {"reasoning": reasoning}
    message = messages.AIMessage(content="answer", usage_metadata=usage)
    result = outputs.LLMResult(
        generations=[[outputs.ChatGeneration(message=message) for _ in range(candidates)]],
        llm_output={"token_usage": {"completion_tokens": output}} if output != 1000 else None,
    )
    handler.on_llm_end(result, run_id=run_id)

    (span,) = exporter.get_finished_spans()
    attrs = span.attributes
    # A conflicting provider zero does not replace the existing message total.
    expected_total = 1000 if output == 0 else output
    assert attrs[SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS] == expected_total
    assert attrs[SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE] == 10 + expected_total
    if candidates != 1 or output != 1000:
        assert SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS not in attrs
        assert SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS not in attrs
        return

    reported = attrs[SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED]
    if reasoning is None or reasoning > output:
        assert reported is False
        assert SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS not in attrs
        assert SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS not in attrs
        assert SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS not in attrs
    else:
        assert reported is True
        assert attrs[SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS] == reasoning
        completed = attrs[SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS]
        assert completed == 1000 - reasoning
