# pylint: disable=missing-class-docstring, missing-function-docstring, too-few-public-methods
"""A compiled graph added as a node gets its own invoke_agent span (#2352).

langgraph-supervisor adds its supervisor with add_node(graph) and
langgraph-swarm adds each agent with add_node(name, graph). Neither form was
wrapped, so the agent had no span and its inner nodes could not be told apart.
"""

from typing import TypedDict

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

try:
    import langgraph.graph  # noqa: F401  # pylint: disable=unused-import

    LANGGRAPH_AVAILABLE = True
except ImportError:
    LANGGRAPH_AVAILABLE = False

import openlit

openlit.init(
    environment="openlit-python-testing",
    application_name="openlit-python-langgraph-subgraph-test",
)

pytestmark = pytest.mark.skipif(
    not LANGGRAPH_AVAILABLE, reason="langgraph not installed"
)


class _State(TypedDict):
    x: int


@pytest.fixture(name="exporter")
def _exporter_fixture():
    exporter = InMemorySpanExporter()
    trace.get_tracer_provider().add_span_processor(SimpleSpanProcessor(exporter))
    yield exporter


def _agent(name):
    from langgraph.graph import END, START, StateGraph

    graph = StateGraph(_State)
    graph.add_node("step", lambda state: {"x": state["x"] + 1})
    graph.add_edge(START, "step")
    graph.add_edge("step", END)
    return graph.compile(name=name)


def _team():
    from langgraph.graph import END, START, StateGraph

    graph = StateGraph(_State)
    graph.add_node(_agent("researcher"))
    graph.add_node("writer", _agent("writer"))
    graph.add_edge(START, "researcher")
    graph.add_edge("researcher", "writer")
    graph.add_edge("writer", END)
    return graph.compile()


def _parents(exporter):
    spans = exporter.get_finished_spans()
    by_id = {span.context.span_id: span for span in spans}
    return sorted(
        (
            span.name,
            span.attributes.get("gen_ai.agent.name"),
            by_id[span.parent.span_id].name,
        )
        for span in spans
        if span.name.startswith("invoke_agent")
    )


_EXPECTED = [
    ("invoke_agent researcher", "researcher", "invoke_workflow LangGraph"),
    ("invoke_agent step", "step", "invoke_agent researcher"),
    ("invoke_agent step", "step", "invoke_agent writer"),
    ("invoke_agent writer", "writer", "invoke_workflow LangGraph"),
]


class TestSubgraphAgentSpan:
    def test_invoke(self, exporter):
        assert _team().invoke({"x": 0}) == {"x": 2}
        assert _parents(exporter) == _EXPECTED

    @pytest.mark.asyncio
    async def test_ainvoke(self, exporter):
        assert await _team().ainvoke({"x": 0}) == {"x": 2}
        assert _parents(exporter) == _EXPECTED
