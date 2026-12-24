"""Haystack over the real OpenAI client, against a local server."""

import os

import pytest
import weather_agent
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
from opentelemetry.trace import SpanKind
from opentelemetry.util.genai.types import ContentCapturingMode
from weather_agent import by_operation, tree

from openlit.instrumentation.haystack import HaystackInstrumentor

os.environ["HAYSTACK_TELEMETRY_ENABLED"] = "False"  # Its own usage reports.
pytest.importorskip("haystack")
# pylint: disable=wrong-import-position
from haystack import Document, Pipeline, tracing
from haystack.components.agents import Agent
from haystack.components.generators.chat import OpenAIChatGenerator
from haystack.components.retrievers.in_memory import (
    InMemoryBM25Retriever,
)
from haystack.dataclasses import ChatMessage
from haystack.document_stores.in_memory import InMemoryDocumentStore
from haystack.tools import create_tool_from_function
from haystack.tracing.tracer import NullTracer
from haystack.utils import Secret

ONE_RUN = {
    "invoke_agent": 1,
    "invoke_agent > chat priced-model": 2,
    "invoke_agent > execute_tool weather": 1,
}
QUESTION = [ChatMessage.from_user("Weather in Paris?")]


def broken(city: str) -> str:
    """Tell the weather."""
    raise RuntimeError(f"no {city}")


def make_agent(server, function=weather_agent.weather):
    """Build an agent that talks to the local server."""
    server.reply = weather_agent.reply
    generator = OpenAIChatGenerator(
        model="priced-model",
        api_key=Secret.from_token("test"),
        api_base_url=server.url,
        max_retries=0,
    )
    tool = create_tool_from_function(function, name="weather")
    return Agent(chat_generator=generator, tools=[tool], system_prompt="Be brief")


@pytest.fixture(name="agent")
def _agent(telemetry, server):
    telemetry.instrument(OpenAIInstrumentor)
    telemetry.instrument(HaystackInstrumentor)
    return make_agent(server)


async def run(agent, is_async):
    """Run an agent either way."""
    if is_async:
        return await agent.run_async(messages=QUESTION)
    return agent.run(messages=QUESTION)


@pytest.mark.parametrize("is_async", [False, True])
async def test_run(agent, telemetry, is_async):
    """One run gives one agent, its model calls priced once, and its tool."""
    result = await run(agent, is_async)
    assert result["last_message"].text == "Sunny"
    spans = telemetry.spans()
    assert tree(spans) == ONE_RUN
    assert all(
        span.attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
        for span in by_operation(spans, "chat")
    )
    (span,) = by_operation(spans, "invoke_agent")
    assert "Paris" in str(span.attributes["gen_ai.input.messages"])
    assert "Sunny" in str(span.attributes["gen_ai.output.messages"])
    assert "weather" in str(span.attributes["gen_ai.tool.definitions"])
    (tool,) = by_operation(spans, "execute_tool")
    assert tool.attributes["gen_ai.tool.call.arguments"] == {"city": "Paris"}
    assert "Sunny in Paris" in str(tool.attributes["gen_ai.tool.call.result"])


def test_stream(agent, telemetry):
    """Streaming to a callback looks the same."""
    chunks = []
    agent.run(messages=QUESTION, streaming_callback=chunks.append)
    assert chunks
    assert tree(telemetry.spans()) == ONE_RUN


@pytest.mark.parametrize("is_async", [False, True])
async def test_pipeline(agent, telemetry, is_async):
    """A pipeline is the workflow around its retriever and agent."""
    store = InMemoryDocumentStore()
    store.write_documents([Document(id="d1", content="Paris is sunny")])
    pipeline = Pipeline(metadata={"name": "trip"})
    pipeline.add_component("search", InMemoryBM25Retriever(store))
    pipeline.add_component("helper", agent)
    data = {"search": {"query": "Paris"}, "helper": {"messages": QUESTION}}
    if is_async:
        await pipeline.run_async(data)
    else:
        pipeline.run(data)
    spans = telemetry.spans()
    (retrieval,) = by_operation(spans, "retrieval")
    assert tree(spans) == {
        "invoke_workflow trip": 1,
        f"invoke_workflow trip > {retrieval.name}": 1,
        "invoke_workflow trip > invoke_agent helper": 1,
        "invoke_agent helper > chat priced-model": 2,
        "invoke_agent helper > execute_tool weather": 1,
    }
    assert retrieval.kind is SpanKind.INTERNAL
    assert "Paris" in retrieval.attributes["gen_ai.retrieval.query.text"]
    assert "d1" in str(retrieval.attributes["gen_ai.retrieval.documents"])


def test_error(agent, telemetry, server):
    """A failed model call fails the run and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(Exception, match="400"):
        agent.run(messages=QUESTION)
    chat, span = telemetry.spans()
    assert chat.name == "chat priced-model"
    assert span.attributes["error.type"]
    assert not span.status.is_ok


def test_tool_error(telemetry, server):
    """A failed tool fails its span only."""
    telemetry.instrument(HaystackInstrumentor)
    make_agent(server, broken).run(messages=QUESTION)
    tool, span = telemetry.spans()
    assert tool.attributes["error.type"] == "_OTHER"
    assert span.status.is_unset


def test_content_off(telemetry, server):
    """No prompt, answer or tool data is recorded."""
    telemetry.instrument(
        HaystackInstrumentor, content_capturing_mode=ContentCapturingMode.NO_CONTENT
    )
    make_agent(server).run(messages=QUESTION)
    assert telemetry.spans()
    recorded = "".join(span.to_json() for span in telemetry.spans())
    assert not any(t in recorded for t in ("Paris", "Sunny", "Be brief"))


def test_the_apps_tracer_keeps_working(telemetry, server):
    """A tracer the app set gets everything, and is put back at the end."""

    class Users(NullTracer):
        """Remembers what it was asked to trace."""

        operations = []

        def trace(self, operation_name, tags=None, parent_span=None):
            """Note the name."""
            self.operations.append(operation_name)
            return super().trace(operation_name, tags, parent_span)

    users = Users()
    tracing.enable_tracing(users)
    try:
        instance = telemetry.instrument(HaystackInstrumentor)
        make_agent(server).run(messages=QUESTION)
        assert "haystack.agent.step.llm" in users.operations
        assert telemetry.spans()
        instance.uninstrument()
        assert tracing.tracer.actual_tracer is users
    finally:
        tracing.disable_tracing()
