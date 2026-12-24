"""One request makes one trace, with every model call in it exactly once.

These run real frameworks on top of a real OpenAI client, with all of their
instrumentations on together, against a local server.
"""

from collections import Counter
from concurrent.futures import ThreadPoolExecutor

import pytest

# pylint: disable=wrong-import-position
agents = pytest.importorskip("agents")
openai = pytest.importorskip("openai")
langgraph = pytest.importorskip("langgraph.graph")
langchain_agents = pytest.importorskip("langchain.agents")
langchain_openai = pytest.importorskip("langchain_openai")

from langchain_core.tools import tool
from opentelemetry.instrumentation.genai.langchain import LangChainInstrumentor
from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
from opentelemetry.instrumentation.genai.openai_agents import OpenAIAgentsInstrumentor
from opentelemetry.instrumentation.threading import ThreadingInstrumentor

MODEL = "priced-model"
USAGE = {"prompt_tokens": 1000, "completion_tokens": 0, "total_tokens": 1000}


def model(_path, body):
    """Ask for the first tool once, then answer."""
    called = any(message["role"] == "tool" for message in body["messages"])
    message = {"role": "assistant", "content": "done"}
    if body.get("tools") and not called:
        function = {"name": body["tools"][0]["function"]["name"]}
        call = {"id": "t1", "type": "function"}
        call["function"] = {**function, "arguments": '{"question": "x"}'}
        message = {"role": "assistant", "content": None, "tool_calls": [call]}
    finish = "tool_calls" if message.get("tool_calls") else "stop"
    base = {"id": "r1", "created": 1, "model": body["model"]}
    if not body.get("stream"):
        choice = {"index": 0, "finish_reason": finish, "message": message}
        return {
            **base,
            "object": "chat.completion",
            "choices": [choice],
            "usage": USAGE,
        }
    choice = {"index": 0, "finish_reason": finish, "delta": message}
    chunk = {**base, "object": "chat.completion.chunk"}
    return [{**chunk, "choices": [choice]}, {**chunk, "choices": [], "usage": USAGE}]


@pytest.fixture(name="url")
def _url(telemetry, server, monkeypatch):
    monkeypatch.setenv("LANGSMITH_TRACING", "false")
    # Its default exporter would send traces to OpenAI.
    agents.set_trace_processors([])
    for instrumentor in (
        OpenAIInstrumentor,
        LangChainInstrumentor,
        OpenAIAgentsInstrumentor,
        ThreadingInstrumentor,
    ):
        telemetry.instrument(instrumentor)
    server.reply = model
    return server.url


def tree(spans):
    """Describe spans as nested (name, children) pairs."""
    known = {span.context.span_id for span in spans}

    def children(parent):
        found = [
            span
            for span in spans
            if (span.parent.span_id if span.parent else None) == parent
            or (parent is None and span.parent and span.parent.span_id not in known)
        ]
        return [
            (span.name, children(span.context.span_id))
            for span in sorted(found, key=lambda span: span.start_time)
        ]

    return children(None)


def operations(spans):
    """Count spans by GenAI operation."""
    return Counter(span.attributes.get("gen_ai.operation.name") for span in spans)


def ask(url):
    """Call the model with the plain client."""
    client = openai.OpenAI(api_key="test", base_url=url)
    messages = [{"role": "user", "content": "x"}]
    return client.chat.completions.create(model=MODEL, messages=messages)


def chat_model(url, **options):
    """Build a LangChain model on the same server."""
    return langchain_openai.ChatOpenAI(
        model=MODEL, base_url=url, api_key="test", **options
    )


def test_framework_model_call_is_recorded_once(url, telemetry):
    """LangChain calls OpenAI underneath: one call, one span, one cost."""
    chat_model(url).invoke("x")
    assert len(list(chat_model(url, stream_usage=True).stream("x"))) > 0
    spans = telemetry.spans()
    assert operations(spans) == {"chat": 2}
    assert [span.attributes["gen_ai.usage.cost"] for span in spans] == [1.0, 1.0]
    counts = telemetry.metrics()["gen_ai.client.inference.duration"]
    assert sum(point.count for point in counts) == 2


def test_agent_with_a_model_call_inside_its_tool(url, telemetry):
    """A call made by the app's own tool is real, and sits beneath the tool."""

    @tool
    def search(question: str) -> str:
        """Search."""
        ask(url)
        return question

    agent = langchain_agents.create_agent(chat_model(url), [search], name="researcher")
    agent.invoke({"messages": [("user", "x")]})
    chat = f"chat {MODEL}"
    assert tree(telemetry.spans()) == [
        (
            "invoke_agent researcher",
            [(chat, []), ("execute_tool search", [(chat, [])]), (chat, [])],
        )
    ]


async def test_one_framework_inside_another(url, telemetry):
    """OpenAI Agents -> tool -> LangChain agent -> tool -> OpenAI: one trace."""

    @tool
    def search(question: str) -> str:
        """Search."""
        ask(url)
        return question

    inner = langchain_agents.create_agent(chat_model(url), [search], name="researcher")

    @agents.function_tool
    async def delegate(question: str) -> str:
        """Delegate."""
        await inner.ainvoke({"messages": [("user", question)]})
        return "found"

    client = openai.AsyncOpenAI(api_key="test", base_url=url)
    boss = agents.Agent(
        name="boss",
        model=agents.OpenAIChatCompletionsModel(MODEL, client),
        tools=[delegate],
    )
    await agents.Runner.run(boss, "x")

    spans = telemetry.spans()
    assert len({span.context.trace_id for span in spans}) == 1
    counts = operations(spans)
    # Two for the boss, two for the researcher, one by the search tool.
    assert counts["chat"] == 5
    assert counts["execute_tool"] == 2
    assert counts["invoke_agent"] == 2
    total = sum(span.attributes.get("gen_ai.usage.cost", 0) for span in spans)
    assert total == pytest.approx(5.0)


def test_threads_stay_in_the_trace(url, telemetry):
    """Calls handed to a thread pool belong to the request that made them."""
    request_span = telemetry.tracer.start_as_current_span("request")
    with request_span as request, ThreadPoolExecutor() as pool:
        list(pool.map(lambda _: ask(url), range(3)))
    chats = [span for span in telemetry.spans() if span.name.startswith("chat")]
    assert len(chats) == 3
    assert {span.parent.span_id for span in chats} == {request.context.span_id}


def test_an_agent_as_a_node_of_a_graph(url, telemetry):
    """It keeps a span of its own, with its model calls beneath it."""

    def call(_state):
        ask(url)
        return {}

    inner = langchain_agents.create_agent(chat_model(url), [], name="inner")
    outer = langgraph.StateGraph(langgraph.MessagesState)
    outer.add_node("helper", inner)
    outer.add_node("after", call)
    outer.add_edge(langgraph.START, "helper")
    outer.add_edge("helper", "after")
    outer.compile(name="outer").invoke({"messages": [("user", "x")]})
    chat = f"chat {MODEL}"
    assert tree(telemetry.spans()) == [
        (
            "invoke_workflow outer",
            [("invoke_agent inner", [(chat, [])]), (chat, [])],
        )
    ]
