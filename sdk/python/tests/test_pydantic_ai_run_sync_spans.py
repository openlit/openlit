# pylint: disable=redefined-outer-name, missing-function-docstring
"""Regression test: one ``Agent.run_sync`` call must produce one agent span.

``Agent.run_sync`` is implemented on top of ``Agent.run``, and the Pydantic AI
instrumentor wraps both of them without any re-entrancy guard. A single
``run_sync`` call therefore emits two nested agent spans (``invoke_agent
<name>`` from the sync wrapper and ``execute_task <name>`` from the async
wrapper), each carrying the full ``gen_ai.usage.*`` token counts, so the run's
token usage is double-counted by anything that aggregates spans.

Both entry points must also produce the same span shape, an ``invoke_agent
<name>`` span with ``gen_ai.operation.name=invoke_agent`` as in the OTel GenAI
agent span conventions, and agents called while a ``run_sync`` is in progress
must still get their own span.

The test drives a real ``pydantic_ai.Agent`` with the offline ``TestModel``,
so no network access or API key is needed.
"""

import asyncio
import importlib.metadata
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
from opentelemetry.instrumentation import dependencies
from wrapt import wrap_function_wrapper

from openlit._config import OpenlitConfig
import openlit.instrumentation.pydantic_ai as pydantic_ai_instrumentation
from openlit.instrumentation.pydantic_ai import PydanticAIInstrumentor

AGENT_OPERATIONS = ("invoke_agent", "execute_task")


@pytest.fixture
def exporter(monkeypatch):
    OpenlitConfig.reset_to_defaults()
    exp = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exp))
    # The instrumentor calls trace.get_tracer(__name__) on the global API, so
    # route it to the in-memory provider for the duration of the test.
    monkeypatch.setattr(
        pydantic_ai_instrumentation.trace,
        "get_tracer",
        lambda *args, **kwargs: provider.get_tracer("test"),
    )
    instrumentor = PydanticAIInstrumentor()
    instrumentor.instrument(capture_message_content=True)
    try:
        yield exp
    finally:
        if instrumentor.is_instrumented_by_opentelemetry:
            instrumentor.uninstrument()


def _agent_spans(spans, agent_name):
    return [
        span
        for span in spans
        if span.name.split(" ", 1)[0] in AGENT_OPERATIONS
        and span.attributes.get("gen_ai.agent.name") == agent_name
    ]


def test_run_sync_emits_a_single_agent_span(exporter):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    agent = Agent(TestModel(custom_output_text="Paris"), name="helper")
    agent.run_sync("Capital of France?")

    spans = exporter.get_finished_spans()
    agent_spans = _agent_spans(spans, "helper")
    assert len(agent_spans) == 1, [span.name for span in agent_spans]
    assert agent_spans[0].name == "invoke_agent helper"
    assert agent_spans[0].attributes.get("gen_ai.operation.name") == "invoke_agent"

    spans_with_usage = [
        span.name
        for span in spans
        if span.attributes.get("gen_ai.usage.input_tokens") is not None
    ]
    assert len(spans_with_usage) == 1, spans_with_usage


def test_run_emits_a_single_invoke_agent_span(exporter):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    agent = Agent(TestModel(custom_output_text="Paris"), name="helper")
    asyncio.run(agent.run("Capital of France?"))

    agent_spans = _agent_spans(exporter.get_finished_spans(), "helper")
    assert [span.name for span in agent_spans] == ["invoke_agent helper"]
    assert agent_spans[0].attributes.get("gen_ai.operation.name") == "invoke_agent"


@pytest.mark.parametrize("run_async", [False, True], ids=["sync", "async"])
@pytest.mark.parametrize("output", [False, 0, None])
def test_falsy_output_is_recorded(exporter, run_async, output):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    if output is None:
        model = TestModel(custom_output_text="")
        agent = Agent(model, output_type=str | None, name="helper")
    else:
        model = TestModel(custom_output_args=output)
        agent = Agent(model, output_type=type(output), name="helper")

    if run_async:
        result = asyncio.run(agent.run("Return a value"))
    else:
        result = agent.run_sync("Return a value")
    assert type(result.output) is type(output)
    assert result.output == output

    (span,) = _agent_spans(exporter.get_finished_spans(), "helper")
    assert span.attributes.get("gen_ai.output.messages") == str(output)


def test_agent_called_from_run_sync_tool_keeps_its_span(exporter):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    delegate = Agent(TestModel(custom_output_text="Paris"), name="delegate")
    parent = Agent(TestModel(), name="parent")

    @parent.tool_plain
    async def ask_delegate(question: str) -> str:
        result = await delegate.run(question)
        return result.output

    parent.run_sync("Capital of France?")

    spans = exporter.get_finished_spans()
    parent_spans = _agent_spans(spans, "parent")
    delegate_spans = _agent_spans(spans, "delegate")
    assert len(parent_spans) == 1, [span.name for span in parent_spans]
    assert len(delegate_spans) == 1, [span.name for span in delegate_spans]


def test_uninstrument_stops_emitting_agent_spans(exporter):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    agent = Agent(TestModel(custom_output_text="Paris"), name="helper")
    assert agent.run_sync("Capital of France?").output == "Paris"
    assert len(_agent_spans(exporter.get_finished_spans(), "helper")) == 1

    PydanticAIInstrumentor().uninstrument()
    exporter.clear()

    agent = Agent(TestModel(custom_output_text="Rome"), name="helper")
    assert agent.run_sync("Capital of Italy?").output == "Rome"
    assert not exporter.get_finished_spans()


def test_uninstrument_leaves_a_wrapper_installed_by_the_application(
    monkeypatch, request
):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    monkeypatch.setattr(Agent, "run", Agent.run)
    exporter = request.getfixturevalue("exporter")
    calls = []

    def application_wrapper(wrapped, instance, args, kwargs):
        calls.append(instance)
        return wrapped(*args, **kwargs)

    wrap_function_wrapper(Agent, "run", application_wrapper)
    PydanticAIInstrumentor().uninstrument()
    agent = Agent(TestModel(custom_output_text="Rome"), name="helper")

    assert agent.run_sync("Capital of Italy?").output == "Rome"
    assert calls == [agent]
    assert not exporter.get_finished_spans()


def test_failed_instrumentation_restores_previously_wrapped_methods(monkeypatch):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel

    original_init = Agent.__init__
    original_run_sync = Agent.run_sync
    monkeypatch.setattr(Agent, "__init__", original_init)
    monkeypatch.setattr(Agent, "run_sync", original_run_sync)

    def fail_to_create_wrapper(*args):
        raise RuntimeError("cannot create async wrapper")

    monkeypatch.setattr(
        pydantic_ai_instrumentation, "async_agent_run", fail_to_create_wrapper
    )
    instrumentor = PydanticAIInstrumentor()
    with pytest.raises(RuntimeError, match="cannot create async wrapper"):
        instrumentor.instrument()

    assert Agent.__init__ is original_init
    assert Agent.run_sync is original_run_sync
    assert not instrumentor.is_instrumented_by_opentelemetry


def test_slim_distribution_emits_agent_span(monkeypatch, request):
    from pydantic_ai import Agent  # pylint: disable=import-outside-toplevel
    from pydantic_ai.models.test import (  # pylint: disable=import-outside-toplevel
        TestModel,
    )

    version = importlib.metadata.version
    try:
        version("pydantic-ai-slim")
    except importlib.metadata.PackageNotFoundError:
        pytest.skip("pydantic-ai-slim is required")

    def slim_only(name):
        if name == "pydantic-ai":
            raise importlib.metadata.PackageNotFoundError(name)
        return version(name)

    monkeypatch.setattr(importlib.metadata, "version", slim_only)
    monkeypatch.setattr(dependencies, "version", slim_only)
    exporter = request.getfixturevalue("exporter")

    agent = Agent(TestModel(custom_output_text="Paris"), name="helper")
    assert agent.run_sync("Capital of France?").output == "Paris"
    assert len(_agent_spans(exporter.get_finished_spans(), "helper")) == 1


def test_full_distribution_is_used_when_slim_is_absent(monkeypatch):
    distribution = importlib.metadata.distribution

    def without_slim(name):
        if name == "pydantic-ai-slim":
            raise importlib.metadata.PackageNotFoundError(name)
        return distribution(name)

    monkeypatch.setattr(importlib.metadata, "distribution", without_slim)

    assert PydanticAIInstrumentor().instrumentation_dependencies() == (
        "pydantic-ai >= 0.2.17",
    )
