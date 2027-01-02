"""What OpenLIT adds to spans, whichever instrumentation made them."""

import asyncio
import json
import re
import sys
from importlib import import_module
from operator import attrgetter
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode
from opentelemetry.util.genai.handler import TelemetryHandler
from opentelemetry.util.genai.types import (
    ContentCapturingMode,
    FunctionToolDefinition,
    InputMessage,
    OutputMessage,
    TextPart,
)

import openlit
from openlit import _redact, _upstream
from openlit._chat import ChatStream, content_parts, message_parts, start_chat
from openlit._database import start_query
from openlit._integration import Call, Integration, Patch
from openlit._pricing import Pricing
from openlit._processor import ContentHook, OpenLITSpanProcessor
from openlit._redact import Redactor
from openlit._responses import finish_responses
from openlit._versioning import agent_version_hash

PRICE = {"promptPrice": 1.0, "completionPrice": 2.0}


@pytest.fixture(name="record")
def _record():
    """Return a function that records one operation and gives back its span."""

    def record(fill, *, operation="inference", mode="SPAN_ONLY", hook=None, **options):
        exporter = InMemorySpanExporter()
        provider = TracerProvider()
        prices = Pricing()
        prices.set({"chat": {"m": PRICE}, "embeddings": {"e": 1.0}})
        provider.add_span_processor(SimpleSpanProcessor(exporter))
        provider.add_span_processor(OpenLITSpanProcessor(prices, **options))
        handler = TelemetryHandler(
            tracer_provider=provider,
            completion_hook=hook,
            content_capturing_mode=ContentCapturingMode[mode],
        )
        if operation == "agent":
            invocation = handler.invoke_local_agent(agent_name="a", request_model="m")
        elif operation == "embedding":
            invocation = handler.embedding("openai", request_model="e")
        else:
            invocation = handler.inference("openai", request_model="m")
        with invocation:
            fill(invocation)
        (span,) = exporter.get_finished_spans()
        return span.attributes

    return record


def _usage(invocation):
    invocation.input_tokens = 3000
    invocation.output_tokens = 500


def test_cost_of_model_calls(record):
    """Chat and embeddings are priced from their tokens."""
    chat = record(_usage)
    assert chat["gen_ai.usage.cost"] == pytest.approx(4.0)
    assert chat["gen_ai.usage.cost.currency"] == "USD"

    def fill(invocation):
        invocation.input_tokens = 2000

    assert record(fill, operation="embedding")["gen_ai.usage.cost"] == 2.0


def test_agents_are_not_priced(record):
    """An agent's tokens are the sum of its calls; pricing them counts twice."""
    attributes = record(_usage, operation="agent")
    assert attributes["gen_ai.usage.input_tokens"] == 3000
    assert "gen_ai.usage.cost" not in attributes


def test_cost_reported_by_an_agent_runtime_is_counted(record):
    """Claude Code gives one cost for a run whose calls cannot be priced."""
    counted = []
    histogram = SimpleNamespace(record=lambda cost, labels: counted.append(cost))

    def fill(invocation):
        invocation.attributes["gen_ai.usage.cost"] = 0.5

    attributes = record(fill, operation="agent", cost_histogram=histogram)
    assert attributes["gen_ai.usage.cost.currency"] == "USD"
    record(_usage, operation="agent", cost_histogram=histogram)
    assert counted == [0.5]


def test_unknown_models_have_no_cost():
    """No price is not the same as free."""
    assert Pricing().chat("mystery", input_tokens=1) is None


def test_cached_tokens_are_part_of_the_input():
    """Cached tokens are repriced, never added on top."""
    prices = Pricing()
    prices.set({"chat": {"m": {**PRICE, "cacheReadPrice": 0.1}, "plain": PRICE}})
    tokens = {"input_tokens": 3000, "cache_read_tokens": 2000}
    assert prices.chat("m", **tokens) == pytest.approx(1.0 + 0.2)
    assert prices.chat("plain", **tokens) == pytest.approx(3.0)
    assert prices.chat("openai/m", input_tokens=1000) == pytest.approx(1.0)


def test_scoped_attributes(record):
    """Blocks nest, and a session is a conversation id."""

    def run():
        return record(lambda _: None, custom_attributes={"team": "x"})

    with openlit.attributes(customer="acme"), openlit.session("s1"):
        with openlit.agent_version("v2"), openlit.attributes({"user.id": "u"}):
            inner = run()
        outer = run()
    expected = {
        "team": "x",
        "customer": "acme",
        "user.id": "u",
        "gen_ai.conversation.id": "s1",
        "gen_ai.agent.version": "v2",
    }
    assert expected.items() <= inner.items()
    assert "user.id" not in outer
    assert "customer" not in run()
    assert "gen_ai.conversation.id" not in run()


def test_scope_as_decorator(record):
    """One decorator covers sync and async functions."""

    @openlit.attributes(a=1)
    def sync():
        return record(lambda _: None)

    @openlit.attributes(a=1)
    async def later():
        await asyncio.sleep(0)
        return record(lambda _: None)

    assert sync()["a"] == 1
    assert asyncio.run(later())["a"] == 1


def _definition(invocation, prompt="Be nice", schema=None):
    invocation.system_instruction = [TextPart(prompt)]
    invocation.temperature = 0.5
    invocation.tool_definitions = [
        FunctionToolDefinition(name="f", description="d", parameters=schema or {"a": 1})
    ]


def test_version_hash_follows_the_definition(record):
    """The prompt and tools change it. What the user says does not."""
    key = "openlit.agent.version_hash"
    first = record(_definition)[key]

    def other_input(invocation):
        _definition(invocation)
        invocation.input_messages = [InputMessage("user", [TextPart("hi")])]

    assert record(other_input)[key] == first
    assert record(lambda i: _definition(i, prompt="Be mean"))[key] != first
    assert record(lambda i: _definition(i, schema={"b": 1}))[key] != first


def test_version_hash_without_content_capture(record):
    """The hash is the same when the prompt itself is not recorded."""
    key = "openlit.agent.version_hash"
    private = record(_definition, mode="NO_CONTENT", hook=ContentHook())
    assert private[key] == record(_definition)[key]
    assert "Be nice" not in str(private)


def test_token_estimates_without_content_capture(record):
    """They are the same when the text itself is not recorded."""

    def answered(invocation):
        _definition(invocation)
        invocation.input_messages = [InputMessage("user", [TextPart("Hi there")])]
        said = OutputMessage("assistant", [TextPart("Hello!")], finish_reason="stop")
        invocation.output_messages = [said]

    names = ("gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens")
    private = record(answered, mode="NO_CONTENT", hook=ContentHook())
    public = record(answered)
    assert private["gen_ai.usage.input_tokens"] > 0
    assert [private[name] for name in names] == [public[name] for name in names]
    assert "Hi there" not in str(private)


@pytest.mark.parametrize("operation", ["chat", None])
def test_success_is_the_apps_to_tell(telemetry, operation):
    """An instrumentation leaves the status of what went well unset."""
    tracer = telemetry.tracer_provider.get_tracer("other")
    with tracer.start_as_current_span("s") as span:
        if operation:
            span.set_attribute("gen_ai.operation.name", operation)
        span.set_status(StatusCode.OK)
    expected = StatusCode.UNSET if operation else StatusCode.OK
    assert telemetry.spans()[0].status.status_code is expected


def test_version_hash_matches_earlier_releases():
    """Upgrading must not make every agent look changed.

    The expected value was computed with openlit 1.45.1.
    """
    assert (
        agent_version_hash(
            system_instructions=[{"type": "text", "content": "Be  nice, é"}],
            tool_definitions=[
                {"name": "b", "parameters": {"z": 1, "a": [1, 2]}},
                {"name": "a", "parameters": None},
            ],
            model="gpt-4o",
            provider="openai",
            temperature=0.70001,
            max_tokens=100,
        )
        == "58acf1b7f703bf68"
    )


def test_content_is_shortened_in_place(record):
    """Long text is cut without breaking the message around it."""

    def fill(invocation):
        invocation.input_messages = [InputMessage("user", [TextPart("x" * 50)])]

    (message,) = record(fill, max_content_length=10)["gen_ai.input.messages"]
    assert message["role"] == "user"
    assert message["parts"][0]["content"] == "x" * 10 + "..."


def test_upstream_still_has_everything_we_extend():
    """If this fails after an update, see "Updating OpenTelemetry" in AGENTS.md."""
    for path in _upstream.HOOKS:
        owner, method = path.split(".")
        module = import_module(_upstream.module_of(path))
        function = getattr(getattr(module, owner), method)
        assert hasattr(function, "__wrapped__"), f"{path} is gone or was not extended"
    for path, name in _upstream.LIBRARY_HOOKS:
        try:
            module = import_module(path)
        except ModuleNotFoundError as error:
            # Fine when it is the library that is not installed here.
            assert not str(error.name).startswith("opentelemetry"), path
            continue
        function = attrgetter(name)(module)
        assert hasattr(function, "__wrapped__"), f"{name} is gone or was not extended"


def test_only_one_module_uses_private_upstream_modules():
    """Keeps updates simple: there is one place that can break."""
    source = Path(openlit.__file__).parent
    private = re.compile(r"opentelemetry\.util\.genai\._")
    users = [p.name for p in source.rglob("*.py") if private.search(p.read_text())]
    assert users == ["_upstream.py"]


def test_only_a_framework_retrieval_is_internal(telemetry):
    """One with a server is a call to it."""
    handler = TelemetryHandler(tracer_provider=telemetry.tracer_provider)
    handler.retrieval(provider="p").stop()
    handler.retrieval(provider="p", server_address="api.test").stop()
    kinds = [span.kind for span in telemetry.spans()]
    assert kinds == [SpanKind.INTERNAL, SpanKind.CLIENT]


def test_langchain_retriever_is_internal(telemetry):
    """LangChain only tells that a retriever of its own ran."""
    retrievers = pytest.importorskip("langchain_core.retrievers")
    package = import_module("opentelemetry.instrumentation.genai.langchain")

    class Retriever(retrievers.BaseRetriever):
        """Finds nothing."""

        def _get_relevant_documents(self, query, *, run_manager):
            return []

    telemetry.instrument(package.LangChainInstrumentor)
    Retriever().invoke("x")
    (span,) = telemetry.spans()
    assert (span.name, span.kind) == ("retrieval", SpanKind.INTERNAL)


@pytest.mark.parametrize(
    ("result", "recorded"),
    [
        ("Sunny", {"value": "Sunny"}),
        ({"city": "Paris"}, {"value": {"city": "Paris"}}),
        ({"value": 1}, {"value": 1}),
        ({"value": 1, "unit": "C"}, {"value": {"value": 1, "unit": "C"}}),
    ],
)
def test_tool_results_are_objects(telemetry, result, recorded):
    """Whatever a tool returns is recorded under ``value``."""
    handler = TelemetryHandler(
        tracer_provider=telemetry.tracer_provider,
        content_capturing_mode=ContentCapturingMode.SPAN_ONLY,
    )
    with handler.tool("t") as tool:
        tool.tool_result = result
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.tool.call.result"] == recorded


def test_parts_we_do_not_know_keep_their_type():
    """Nothing a message held disappears without a trace."""
    parts = content_parts(
        [
            {"type": "text", "text": "Hi"},
            {"type": "hologram", "data": "secret"},
            {"type": "input_audio", "input_audio": {"data": "secret"}},
        ]
    )
    assert parts[0].content == "Hi"
    assert parts[1] == {"type": "_OTHER", "type_original": "hologram"}
    assert parts[2].modality == "audio"
    assert "secret" not in str(parts)


def test_refusal_is_recorded_as_the_answer():
    """A model that declines still gives an answer worth showing."""
    refusal = "I'm sorry, I can't help with that."
    # Chat shape: content is null and the text is in `refusal`.
    parts = message_parts({"role": "assistant", "content": None, "refusal": refusal})
    assert len(parts) == 1 and isinstance(parts[0], TextPart)
    assert [part.content for part in parts] == [refusal]
    # Responses shape: the refusal is a content part of its own.
    parts = content_parts([{"type": "refusal", "refusal": refusal}])
    assert len(parts) == 1 and isinstance(parts[0], TextPart)
    assert [part.content for part in parts] == [refusal]
    # Streamed: the refusal arrives in pieces, like text does.
    stream = ChatStream(SimpleNamespace(capture_content=True))
    stream.add({"choices": [{"delta": {"refusal": "I'm sorry, "}}]})
    stream.add({"choices": [{"delta": {"refusal": "I can't help with that."}}]})
    invocation = SimpleNamespace()
    stream.finish(invocation)
    (message,) = invocation.output_messages
    assert len(message.parts) == 1 and isinstance(message.parts[0], TextPart)
    assert [part.content for part in message.parts] == [refusal]


def test_metrics_name_the_innermost_agent(telemetry):
    """Model calls are counted for the agent that made them."""
    reader = InMemoryMetricReader()
    handler = TelemetryHandler(
        tracer_provider=telemetry.tracer_provider,
        meter_provider=MeterProvider(metric_readers=[reader]),
    )

    def ask(model):
        with handler.inference("openai", request_model=model) as call:
            call.input_tokens = 1

    ask("none")
    with handler.invoke_local_agent(agent_name="outer"):
        ask("outer")
        with handler.invoke_local_agent(agent_name="inner"):
            ask("inner")
        with handler.invoke_local_agent():
            ask("unnamed")
    metrics = reader.get_metrics_data().resource_metrics[0].scope_metrics[0].metrics
    checked = 0
    for metric in metrics:
        if not metric.name.startswith("gen_ai.client."):
            continue
        names = {
            point.attributes["gen_ai.request.model"]: point.attributes.get(
                "gen_ai.agent.name"
            )
            for point in metric.data.data_points
        }
        assert names == {
            "none": None,
            "outer": "outer",
            "inner": "inner",
            "unnamed": None,
        }
        checked += 1
    assert checked >= 2
    for span in telemetry.spans():
        if span.attributes["gen_ai.operation.name"] == "chat":
            assert "gen_ai.agent.name" not in span.attributes


@pytest.mark.parametrize("capture", [True, False])
def test_only_chunks_with_output_are_timed(monkeypatch, telemetry, capture):
    """A role, an id, the usage or an end mark is no piece of the answer."""
    outputs = [
        {"content": "a"},
        {"reasoning_content": "hm"},
        {"refusal": "no"},
        {"audio": {"data": "UklG"}},
        {"tool_calls": [{"index": 0, "id": "t", "function": {"name": "f"}}]},
        {"tool_calls": [{"index": 0, "function": {"arguments": "{}"}}]},
    ]
    others = [
        {"role": "assistant", "content": ""},
        {"audio": {"id": "a1"}},
        {"tool_calls": [{"index": 0, "id": "t", "function": {"arguments": ""}}]},
        {},
    ]
    chunks = [{"choices": [{"delta": delta}]} for delta in others + outputs]
    chunks += [{"choices": [{"delta": {}, "finish_reason": "stop"}]}, {"usage": {}}]

    class Client:
        """A provider's client."""

        def create(self, **_request):
            """Answer in pieces."""
            return iter(chunks)

    class Acme(Integration):
        """An integration with only the shared helpers."""

        name = "acme"
        patches = [Patch("acme", "Client.create", start_chat("acme"), None, ChatStream)]

    library = ModuleType("acme")
    library.Client = Client
    monkeypatch.setitem(sys.modules, "acme", library)
    mode = "SPAN_ONLY" if capture else "NO_CONTENT"
    telemetry.instrument(Acme, content_capturing_mode=ContentCapturingMode[mode])
    assert len(list(Client().create(model="m"))) == len(chunks)
    metrics = telemetry.metrics()
    (first,) = metrics["gen_ai.client.inference.time_to_first_chunk"]
    (rest,) = metrics["gen_ai.client.inference.time_per_output_chunk"]
    assert (first.count, rest.count) == (1, len(outputs) - 1)


@pytest.mark.parametrize(
    ("status", "reason"),
    [("cancelled", "interrupted"), ("failed", "error"), ("completed", "stop")],
)
def test_finish_reason_of_a_response(telemetry, status, reason):
    """A response somebody cancelled did not go wrong."""
    handler = TelemetryHandler(tracer_provider=telemetry.tracer_provider)
    invocation = handler.inference("acme", request_model="m")
    call = SimpleNamespace(capture_content=False)
    finish_responses(invocation, {"id": "r", "status": status}, call)
    invocation.stop()
    (span,) = telemetry.spans()
    assert span.attributes["gen_ai.response.finish_reasons"] == (reason,)


def test_buckets_are_those_of_the_conventions(telemetry):
    """Dashboards add up histograms, which works only if all have the same."""

    class Database(Integration):
        """An integration without patches."""

        name = "db"

    integration = telemetry.instrument(Database)
    call = Call(integration, print, None, (), {})
    start_query("acme", "query")(call).stop()
    (point,) = telemetry.metrics()["db.client.operation.duration"]
    assert point.explicit_bounds == (
        *(0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10),
    )


def test_patterns_that_need_digits():
    """They are skipped for text without any, so must not match such text."""
    patterns = {
        item["label"]: item["regex"]
        for item in json.loads(
            Path(openlit.__file__).with_name("redaction.json").read_text("utf-8")
        )["patterns"]
    }
    text = "".join(map(chr, range(32, 127))).translate(dict.fromkeys(range(48, 58)))
    for label in _redact._NEED_DIGITS:
        # Every way through these needs a group of digits.
        assert re.search(r"\\d\{\d\}|\[0-5\]", patterns[label])
        assert not re.search(patterns[label], text * 3, re.ASCII)
    assert Redactor().text("call 212-555-0143 now") == "call [REDACTED:phone-us] now"


def _calls(*pieces):
    """Put a streamed response back together, and return its tool calls."""
    stream = ChatStream(SimpleNamespace(capture_content=True))
    for piece in pieces:
        stream.add({"choices": [{"delta": {"tool_calls": piece}}]})
    invocation = SimpleNamespace()
    stream.finish(invocation)
    (message,) = invocation.output_messages
    return [(part.id, part.name, part.arguments) for part in message.parts]


def _piece(name=None, arguments=None, **fields):
    return {"function": {"name": name, "arguments": arguments}, **fields}


def test_tool_calls_without_a_number():
    """An id, else a name, tells where the next one starts."""
    assert _calls(
        [_piece("a", "", id="1")],
        [_piece("b", '{"x":', id="2")],
        [_piece(None, "1}")],
        [_piece("a", "{}", id="1")],
        [_piece("c", "{}")],
        [_piece("c", "{}")],
    ) == [("1", "a", {}), ("2", "b", {"x": 1}), (None, "c", {}), (None, "c", {})]
    assert len(_calls([_piece("a", "{}"), _piece("b", "{}")])) == 2


def test_tool_calls_with_a_number():
    """Their pieces can come in any order."""
    assert _calls(
        [_piece("a", '{"x"', index=0, id="1")],
        [_piece("b", "{}", index=1, id="2")],
        [_piece(None, ":1}", index=0)],
    ) == [("1", "a", {"x": 1}), ("2", "b", {})]


def test_fallback_prices(monkeypatch):
    """The optional price table has both lifetimes of a cache."""
    row = SimpleNamespace(
        provider="anthropic",
        input=1000,
        output=2000,
        cache_read=None,
        cache_write={"5m": 1250, "1h": 2000},
    )
    table = SimpleNamespace(lookup=lambda _model: row)
    monkeypatch.setitem(sys.modules, "llm_prices", table)
    cost = Pricing().chat(
        "only-in-the-table",
        input_tokens=1000,
        cache_write_tokens=500,
        hour_cache_write_tokens=200,
    )
    assert cost == pytest.approx(1.275)
