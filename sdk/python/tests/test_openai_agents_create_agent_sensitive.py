"""``create_agent`` must not record instructions when the Agents SDK is set to
keep sensitive data out of traces.

The Agents SDK exposes that choice globally through
``OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA`` (and per run through
``RunConfig``). The ``create_agent`` span is built at ``Agent.__init__`` time,
so it follows the global setting.
"""

import sys
import types

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.openai_agents import _wrap_agent_init
from openlit.semcov import SemanticConvention


def _run(monkeypatch, include_sensitive_data):
    run_config = types.ModuleType("agents.run_config")
    run_config._default_trace_include_sensitive_data = lambda: include_sensitive_data
    monkeypatch.setitem(sys.modules, "agents.run_config", run_config)

    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    registry = types.SimpleNamespace(register=lambda *_args: None)

    wrapper = _wrap_agent_init(
        provider.get_tracer("test-openai-agents"),
        "test-env",
        "test-app",
        True,
        registry,
    )

    instance = types.SimpleNamespace(
        name="support",
        model="gpt-4o-mini",
        instructions="You are a helpful support agent.",
        tools=[],
        handoffs=[],
    )
    wrapper(lambda *_args, **_kwargs: None, instance, (), {})
    return exporter.get_finished_spans()[0].attributes


def test_create_agent_omits_instructions_when_sensitive_data_disabled(monkeypatch):
    attrs = _run(monkeypatch, include_sensitive_data=False)

    assert SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS not in attrs
    assert attrs[SemanticConvention.GEN_AI_AGENT_NAME] == "support"


def test_create_agent_keeps_instructions_when_sensitive_data_enabled(monkeypatch):
    attrs = _run(monkeypatch, include_sensitive_data=True)

    assert (
        "You are a helpful support agent."
        in attrs[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS]
    )
