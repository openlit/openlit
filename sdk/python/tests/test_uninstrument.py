# pylint: disable=missing-function-docstring
"""Regression tests: `uninstrument()` must remove the wrappers it installed.

`_uninstrument` was `pass` for OpenAI, Anthropic and Bedrock, so calls kept
being traced, and instrumenting again stacked a second wrapper on every
method: two nested spans per OpenAI call, and Bedrock `converse_stream`
returning a response whose `stream` the app could no longer read.

LangChain did call `unwrap`, but as `("module", "Class.method")`, which
`unwrap` silently ignores, so its callback handler was added twice after a
second `instrument()`.
"""

import httpx
import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from wrapt import BaseObjectProxy, wrap_function_wrapper

from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic import AnthropicInstrumentor
from openlit.instrumentation.bedrock import BedrockInstrumentor
from openlit.instrumentation.langchain import LangChainInstrumentor
from openlit.instrumentation.ollama import OllamaInstrumentor
from openlit.instrumentation.openai import OpenAIInstrumentor


@pytest.fixture(autouse=True)
def _config():
    OpenlitConfig.reset_to_defaults()


def _wrapper_depth(func):
    depth = 0
    while isinstance(func, BaseObjectProxy):
        depth += 1
        func = func.__wrapped__
    return depth


def _openai_target():
    from openai.resources.chat.completions import Completions

    return Completions, "create"


def _anthropic_target():
    from anthropic.resources.messages import AsyncMessages

    return AsyncMessages, "stream"


def _bedrock_target():
    from botocore.client import ClientCreator

    return ClientCreator, "create_client"


@pytest.mark.parametrize(
    "instrumentor_cls, target, layers",
    [
        (OpenAIInstrumentor, _openai_target, 1),
        (AnthropicInstrumentor, _anthropic_target, 1),
        # Bedrock stacks a converse and a converse_stream wrapper.
        (BedrockInstrumentor, _bedrock_target, 2),
    ],
)
def test_uninstrument_removes_wrappers(instrumentor_cls, target, layers):
    owner, name = target()
    instrumentor = instrumentor_cls()
    if instrumentor.is_instrumented_by_opentelemetry:
        instrumentor.uninstrument()
    assert _wrapper_depth(getattr(owner, name)) == 0

    for _ in range(2):
        instrumentor.instrument()
        assert _wrapper_depth(getattr(owner, name)) == layers
        instrumentor.uninstrument()
        assert _wrapper_depth(getattr(owner, name)) == 0


@pytest.fixture(name="ollama_test_clients")
def _ollama_test_clients(monkeypatch):
    ollama = pytest.importorskip("ollama")
    instrumentor = OllamaInstrumentor()
    if instrumentor.is_instrumented_by_opentelemetry:
        instrumentor.uninstrument()
    for owner in (ollama.Client, ollama.AsyncClient):
        monkeypatch.setattr(owner, "_request", vars(owner)["_request"])
    yield ollama, instrumentor
    if instrumentor.is_instrumented_by_opentelemetry:
        instrumentor.uninstrument()


def test_ollama_uninstrument_removes_both_request_wrappers(ollama_test_clients):
    ollama, instrumentor = ollama_test_clients
    owners = (ollama.Client, ollama.AsyncClient)
    for _ in range(2):
        instrumentor.instrument()
        try:
            assert all(_wrapper_depth(getattr(owner, "_request")) == 1 for owner in owners)
        finally:
            instrumentor.uninstrument()
        assert all(_wrapper_depth(getattr(owner, "_request")) == 0 for owner in owners)


def test_ollama_uninstrument_preserves_later_request_wrapper(
    ollama_test_clients, monkeypatch
):
    ollama, instrumentor = ollama_test_clients
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer(__name__)
    monkeypatch.setattr(trace, "get_tracer", lambda *args, **kwargs: tracer)
    observed = []

    def observe_request(wrapped, _instance, args, kwargs):
        observed.append(args[2])
        return wrapped(*args, **kwargs)

    transport = httpx.MockTransport(
        lambda request: httpx.Response(
            200,
            json={
                "model": "llama3.2",
                "message": {"role": "assistant", "content": "pong"},
                "done": True,
                "prompt_eval_count": 3,
                "eval_count": 2,
            },
            request=request,
        )
    )
    client = ollama.Client(host="http://ollama.test", transport=transport)
    try:
        instrumentor.instrument(disable_metrics=True)
        wrap_function_wrapper(ollama.Client, "_request", observe_request)
        outer_wrapper = vars(ollama.Client)["_request"]

        for expected_spans in (1, 0, 1, 0):
            if not expected_spans:
                instrumentor.uninstrument()
                assert vars(ollama.Client)["_request"] is outer_wrapper
            elif not instrumentor.is_instrumented_by_opentelemetry:
                instrumentor.instrument(disable_metrics=True)
            exporter.clear()
            assert client.chat("llama3.2").message.content == "pong"
            assert len(exporter.get_finished_spans()) == expected_spans

        assert observed == ["/api/chat"] * 4
    finally:
        client.close()
        provider.shutdown()


def test_langchain_uninstrument_removes_wrappers():
    import langchain.agents
    from langchain_core.callbacks.manager import BaseCallbackManager
    from langchain_core.embeddings import Embeddings

    targets = [(BaseCallbackManager, "__init__"), (langchain.agents, "create_agent")]
    targets += [
        (Embeddings, name)
        for name in ("embed_documents", "embed_query", "aembed_documents", "aembed_query")
    ]

    def depths():
        return {name: _wrapper_depth(getattr(owner, name)) for owner, name in targets}

    unwrapped = {name: 0 for _, name in targets}
    wrapped_once = {name: 1 for _, name in targets}

    instrumentor = LangChainInstrumentor()
    if instrumentor.is_instrumented_by_opentelemetry:
        instrumentor.uninstrument()
    assert depths() == unwrapped

    for _ in range(2):
        instrumentor.instrument()
        assert depths() == wrapped_once
        instrumentor.uninstrument()
        assert depths() == unwrapped
