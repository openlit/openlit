# pylint: disable=redefined-outer-name, missing-function-docstring
"""Regression test: Pydantic AI agent spans must price prompt-cache tokens.

Pydantic AI's ``input_tokens`` already includes cache reads and writes, which
it reports separately as ``cache_read_tokens`` / ``cache_write_tokens``. The
instrumentation used to pass only ``input_tokens`` to ``get_chat_model_cost``,
so every cached token was billed at the full prompt price: a call that read
90k of its 100k prompt tokens from cache cost $0.072 but was recorded as
$0.315.

The test drives a real ``pydantic_ai.Agent`` with an offline ``FunctionModel``
that returns a fixed usage, so no network access or API key is needed.
"""

import os

import pytest

pytest.importorskip("pydantic_ai")

os.environ.setdefault("PYDANTIC_AI_NO_BANNER", "1")

# pylint: disable=wrong-import-position
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from openlit._config import OpenlitConfig
import openlit.instrumentation.pydantic_ai as pydantic_ai_instrumentation
from openlit.instrumentation.pydantic_ai import PydanticAIInstrumentor

MODEL = "claude-sonnet-4-5"
PRICING = {
    "chat": {
        MODEL: {
            "promptPrice": 0.003,
            "completionPrice": 0.015,
            "cacheReadPrice": 0.0003,
            "cacheCreationPrice": 0.00375,
        }
    }
}


@pytest.fixture
def exporter(monkeypatch):
    OpenlitConfig.reset_to_defaults()
    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    monkeypatch.setattr(
        pydantic_ai_instrumentation.trace,
        "get_tracer",
        lambda *args, **kwargs: provider.get_tracer("test"),
    )
    instrumentor = PydanticAIInstrumentor()
    instrumentor.instrument(pricing_info=PRICING)
    try:
        yield exp
    finally:
        instrumentor.uninstrument()


def _run_agent(**usage):
    # pylint: disable=import-outside-toplevel
    from pydantic_ai import Agent
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    try:
        from pydantic_ai.usage import RequestUsage
    except ImportError:
        pytest.skip("pydantic_ai too old to report cache tokens on usage")

    def reply(messages, info):  # pylint: disable=unused-argument
        return ModelResponse(
            parts=[TextPart("ok")], usage=RequestUsage(**usage), model_name=MODEL
        )

    Agent(FunctionModel(reply, model_name=MODEL)).run_sync("hello")


def _agent_span(exp):
    spans = [
        s
        for s in exp.get_finished_spans()
        if s.attributes.get("gen_ai.usage.cost") is not None
    ]
    assert len(spans) == 1, [s.name for s in exp.get_finished_spans()]
    return spans[0]


def test_cache_read_tokens_are_priced_at_cache_read_rate(exporter):
    _run_agent(input_tokens=100_000, cache_read_tokens=90_000, output_tokens=1_000)

    span = _agent_span(exporter)
    # 10k fresh * 0.003 + 90k cache read * 0.0003 + 1k out * 0.015 per 1k
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.072)
    assert span.attributes["gen_ai.usage.input_tokens"] == 100_000
    assert span.attributes["gen_ai.usage.cache_read.input_tokens"] == 90_000


def test_cache_write_tokens_are_priced_at_cache_creation_rate(exporter):
    _run_agent(input_tokens=100_000, cache_write_tokens=40_000, output_tokens=1_000)

    span = _agent_span(exporter)
    # 60k fresh * 0.003 + 40k cache write * 0.00375 + 1k out * 0.015 per 1k
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.345)
    assert span.attributes["gen_ai.usage.cache_creation.input_tokens"] == 40_000


def test_uncached_cost_is_unchanged(exporter):
    _run_agent(input_tokens=100_000, output_tokens=1_000)

    span = _agent_span(exporter)
    assert span.attributes["gen_ai.usage.cost"] == pytest.approx(0.315)
    assert "gen_ai.usage.cache_read.input_tokens" not in span.attributes
