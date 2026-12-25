# pylint: disable=missing-class-docstring, missing-function-docstring
"""A node that pauses with interrupt() is not a failed agent.

interrupt() raises GraphInterrupt, a GraphBubbleUp control-flow signal that
LangGraph catches itself. The per-node invoke_agent span must not record it.
"""

import asyncio
from typing import TypedDict

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from opentelemetry.trace import StatusCode

try:
    import langgraph.graph  # noqa: F401  # pylint: disable=unused-import

    LANGGRAPH_AVAILABLE = True
except ImportError:
    LANGGRAPH_AVAILABLE = False

import openlit

openlit.init(
    environment="openlit-python-testing",
    application_name="openlit-python-langgraph-interrupt-test",
)

pytestmark = pytest.mark.skipif(
    not LANGGRAPH_AVAILABLE, reason="langgraph not installed"
)


class _State(TypedDict):
    answer: str


@pytest.fixture(name="exporter")
def _exporter_fixture():
    exporter = InMemorySpanExporter()
    trace.get_tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))
    yield exporter


def _ask(_state):
    from langgraph.types import interrupt

    return {"answer": interrupt("approve this?")}


async def _ask_async(state):
    return _ask(state)


def _fail(_state):
    raise ValueError("boom")


async def _fail_async(state):
    return _fail(state)


def _graph(node):
    from langgraph.checkpoint.memory import MemorySaver
    from langgraph.graph import START, StateGraph

    graph = StateGraph(_State)
    graph.add_node("review", node)
    graph.add_edge(START, "review")
    return graph.compile(checkpointer=MemorySaver())


def _run(node, is_async):
    graph = _graph(node)
    config = {"configurable": {"thread_id": "1"}}
    if is_async:
        return asyncio.run(graph.ainvoke({"answer": ""}, config))
    return graph.invoke({"answer": ""}, config)


def _node_span(exporter):
    (span,) = [
        s for s in exporter.get_finished_spans() if s.name == "invoke_agent review"
    ]
    return span


@pytest.mark.parametrize(
    "node, is_async", [(_ask, False), (_ask_async, True)], ids=["sync", "async"]
)
def test_interrupt_is_not_recorded_as_error(exporter, node, is_async):
    result = _run(node, is_async)

    assert result["__interrupt__"][0].value == "approve this?"
    span = _node_span(exporter)
    assert span.status.status_code != StatusCode.ERROR
    assert "error.type" not in span.attributes
    assert not [e for e in span.events if e.name == "exception"]


@pytest.mark.parametrize(
    "node, is_async", [(_fail, False), (_fail_async, True)], ids=["sync", "async"]
)
def test_node_failure_is_still_recorded_once(exporter, node, is_async):
    with pytest.raises(ValueError):
        _run(node, is_async)

    span = _node_span(exporter)
    assert span.status.status_code == StatusCode.ERROR
    assert span.attributes["error.type"] == "ValueError"
    assert len([e for e in span.events if e.name == "exception"]) == 1
