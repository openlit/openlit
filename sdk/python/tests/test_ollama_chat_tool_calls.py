"""Non-streaming Ollama chat responses record tool calls requested through the JSON body."""

import asyncio
from types import SimpleNamespace

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.ollama import async_ollama as async_mod
from openlit.instrumentation.ollama import ollama as sync_mod

TOOL = {
    "type": "function",
    "function": {"name": "get_weather", "parameters": {"type": "object", "properties": {}}},
}
TOOL_CALL = {"function": {"name": "get_weather", "arguments": {"city": "Paris"}}}


@pytest.fixture(name="exporter")
def _exporter(monkeypatch):
    OpenlitConfig()
    monkeypatch.setattr(OpenlitConfig, "custom_metrics_attributes", {})
    monkeypatch.setattr(OpenlitConfig, "custom_span_attributes", {})
    yield InMemorySpanExporter()


def _chat(exporter, kwargs, *, is_async, tool_calls=(TOOL_CALL,)):
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    response = {
        "model": "llama3.2",
        "done": True,
        "done_reason": "stop",
        "prompt_eval_count": 3,
        "eval_count": 1,
        "message": {"role": "assistant", "content": "", "tool_calls": list(tool_calls)},
    }

    def provider_call(*_args, **_kwargs):
        return response

    async def async_provider_call(*args, **kw):
        return provider_call(*args, **kw)

    factory = async_mod.async_chat if is_async else sync_mod.chat
    wrapper = factory(
        version="test-version",
        environment="test-env",
        application_name="test-app",
        tracer=tracer_provider.get_tracer(__name__),
        pricing_info={},
        capture_message_content=True,
        metrics=None,
        disable_metrics=True,
    )
    instance = SimpleNamespace(_client=SimpleNamespace(base_url="http://ollama.test:12345"))
    result = wrapper(async_provider_call if is_async else provider_call, instance, (), kwargs)
    if is_async:
        asyncio.run(result)
    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    return spans[0].attributes


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_tools_in_request_json_are_recorded(exporter, is_async):
    """Client._request carries tools inside json, so the response tool call must still be recorded."""
    kwargs = {
        "json": {
            "model": "llama3.2",
            "messages": [{"role": "user", "content": "weather in Paris?"}],
            "tools": [TOOL],
        },
        "stream": False,
    }
    attributes = _chat(exporter, kwargs, is_async=is_async)
    assert attributes["gen_ai.tool.name"] == "get_weather"
    assert "Paris" in attributes["gen_ai.tool.args"]


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_top_level_tools_keyword_is_still_recorded(exporter, is_async):
    """Callers that hand tools in as a top-level keyword keep their tool-call telemetry."""
    kwargs = {
        "model": "llama3.2",
        "messages": [{"role": "user", "content": "weather in Paris?"}],
        "tools": [TOOL],
        "stream": False,
    }
    attributes = _chat(exporter, kwargs, is_async=is_async)
    assert attributes["gen_ai.tool.name"] == "get_weather"


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_no_tools_requested_records_no_tool_attributes(exporter, is_async):
    """A request that declared no tools does not gain tool attributes."""
    kwargs = {
        "json": {"model": "llama3.2", "messages": [{"role": "user", "content": "hi"}]},
        "stream": False,
    }
    attributes = _chat(exporter, kwargs, is_async=is_async)
    assert not [key for key in attributes if key.startswith("gen_ai.tool.")]


@pytest.mark.parametrize("is_async", [False, True], ids=["sync", "async"])
def test_empty_json_tools_take_precedence_over_top_level_tools(exporter, is_async):
    """An explicit empty tools list in the JSON body wins, as it does for the request attributes."""
    kwargs = {
        "json": {"model": "llama3.2", "messages": [{"role": "user", "content": "hi"}], "tools": []},
        "tools": [TOOL],
        "stream": False,
    }
    attributes = _chat(exporter, kwargs, is_async=is_async)
    assert not [key for key in attributes if key.startswith("gen_ai.tool.")]
