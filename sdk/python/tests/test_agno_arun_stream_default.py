# pylint: disable=missing-function-docstring,import-outside-toplevel
"""Regression tests for Agno's default asynchronous streaming mode."""

import asyncio
import inspect
from collections.abc import AsyncIterator

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from wrapt import wrap_function_wrapper

from openlit._config import OpenlitConfig
from openlit.instrumentation.agno.async_agno import async_general_wrap


@pytest.mark.parametrize("kind", ["agent", "team"])
@pytest.mark.parametrize("change_default", [False, True])
def test_arun_inherits_stream_default(monkeypatch, kind, change_default):
    pytest.importorskip("agno")
    from agno.agent import Agent
    from agno.models.openai import OpenAIChat
    from agno.run.agent import RunContentEvent
    from agno.team import Team

    monkeypatch.setattr(OpenlitConfig, "disable_events", True, raising=False)
    monkeypatch.setattr(OpenlitConfig, "custom_span_attributes", {}, raising=False)
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))

    agent = Agent(model=OpenAIChat(id="test"), name="helper", stream=True)
    if kind == "agent":
        cls = Agent
        target = agent
    else:
        cls = Team
        target = Team(
            members=[agent], model=OpenAIChat(id="test"), name="helper", stream=True
        )

    # Exercise Agno's real arun dispatch without calling a model provider.
    async def _arun_stream(*args, **kwargs):
        yield RunContentEvent(content="hello")

    async def _arun(*args, **kwargs):
        return kwargs["run_response"]

    wrapper = async_general_wrap(
        f"{kind}_arun",
        version="test",
        environment="test",
        application_name="test",
        tracer=provider.get_tracer(__name__),
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )
    if hasattr(cls, "_arun_stream"):
        monkeypatch.setattr(cls, "_arun_stream", _arun_stream)
        monkeypatch.setattr(cls, "_arun", _arun)
        wrap_function_wrapper(cls, "_arun_stream", wrapper)
        wrap_function_wrapper(cls, "_arun", wrapper)
    else:
        run_module = pytest.importorskip(f"agno.{kind}._run")
        monkeypatch.setattr(run_module, "_arun_stream", _arun_stream)
        monkeypatch.setattr(run_module, "_arun", _arun)
        monkeypatch.setattr(cls, "arun", cls.arun)
        wrap_function_wrapper(cls, "arun", wrapper)

    async def collect():
        stream = target.arun("hello")
        if change_default:
            target.stream = False
        if inspect.iscoroutine(stream):
            stream.close()
        assert isinstance(stream, AsyncIterator)
        assert [event.content async for event in stream] == ["hello"]

        if change_default:
            run = target.arun("hello")
            target.stream = True
            assert await run is not None

        result = await target.arun("hello", stream=False)
        assert result is not None

    asyncio.run(collect())
    assert len(exporter.get_finished_spans()) == (3 if change_default else 2)
