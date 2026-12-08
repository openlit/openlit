"""
Regression tests: tool-call arguments stay off the span when content capture is off.

Tool-call arguments are model output, so with ``capture_message_content=False``
only the tool name and call id may be recorded. The OpenAI and Ollama
instrumentors wrote ``gen_ai.tool.args`` regardless of the setting.

Fixes: https://github.com/openlit/openlit/issues/1706
"""

import time

from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention
from openlit.instrumentation.ollama import utils as ollama_utils
from openlit.instrumentation.openai import utils as openai_utils


def _tracer_with_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider.get_tracer(__name__), exporter


_COMMON_KWARGS = {
    "pricing_info": {},
    "server_port": 443,
    "server_address": "api.example.com",
    "environment": "test",
    "application_name": "regression-test",
    "metrics": None,
    "start_time": time.time(),
    "capture_message_content": False,
    "disable_metrics": True,
    "version": "1.0.0",
}


def test_openai_tool_args_not_recorded_without_content_capture():
    """OpenAI chat: tool name and id stay, the arguments do not."""
    tracer, exporter = _tracer_with_exporter()
    response = {
        "id": "chatcmpl-1",
        "model": "gpt-4o-mini",
        "choices": [
            {
                "message": {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {
                                "name": "lookup",
                                "arguments": '{"account": "1234"}',
                            },
                        }
                    ],
                },
                "finish_reason": "tool_calls",
            }
        ],
        "usage": {"prompt_tokens": 5, "completion_tokens": 3},
    }
    with tracer.start_as_current_span("openai.chat") as span:
        openai_utils.process_chat_response(
            response=response,
            request_model="gpt-4o-mini",
            span=span,
            tools=[{"type": "function"}],
            messages=[{"role": "user", "content": "test"}],
            **_COMMON_KWARGS,
        )
    attrs = exporter.get_finished_spans()[0].attributes

    assert attrs[SemanticConvention.GEN_AI_TOOL_NAME] == "lookup"
    assert attrs[SemanticConvention.GEN_AI_TOOL_CALL_ID] == "call_1"
    assert SemanticConvention.GEN_AI_TOOL_ARGS not in attrs


def test_ollama_tool_args_not_recorded_without_content_capture():
    """Ollama chat: tool name stays, the arguments do not."""
    tracer, exporter = _tracer_with_exporter()
    response = {
        "model": "llama3.2",
        "message": {
            "role": "assistant",
            "content": "",
            "tool_calls": [
                {"function": {"name": "lookup", "arguments": {"account": "1234"}}}
            ],
        },
        "done": True,
        "done_reason": "stop",
        "prompt_eval_count": 5,
        "eval_count": 3,
    }
    with tracer.start_as_current_span("ollama.chat") as span:
        ollama_utils.process_chat_response(
            response=response,
            span=span,
            tools=[{"type": "function"}],
            messages=[{"role": "user", "content": "test"}],
            **_COMMON_KWARGS,
        )
    attrs = exporter.get_finished_spans()[0].attributes

    assert attrs[SemanticConvention.GEN_AI_TOOL_NAME] == "lookup"
    assert SemanticConvention.GEN_AI_TOOL_ARGS not in attrs
