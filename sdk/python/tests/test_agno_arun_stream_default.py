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
def test_arun_inherits_stream_default(monkeypatch, kind):
    pytest.importorskip(f"agno.{kind}._run")
    from agno.agent import Agent
    from agno.agent import _run as agent_run
    from agno.models.openai import OpenAIChat
    from agno.run.agent import RunContentEvent
    from agno.team import Team
    from agno.team import _run as team_run

    OpenlitConfig.reset_to_defaults()
    OpenlitConfig.disable_events = True
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))

    agent = Agent(model=OpenAIChat(id="test"), name="helper", stream=True)
    if kind == "agent":
        cls = Agent
        target = agent
        run_module = agent_run
    else:
        cls = Team
        target = Team(
            members=[agent], model=OpenAIChat(id="test"), name="helper", stream=True
        )
        run_module = team_run

    # Exercise Agno's real arun dispatch without calling a model provider.
    async def model_stream(*args, **kwargs):
        yield RunContentEvent(content="hello")

    async def model_response(*args, **kwargs):
        return kwargs["run_response"]

    monkeypatch.setattr(run_module, "_arun_stream", model_stream)
    monkeypatch.setattr(run_module, "_arun", model_response)
    monkeypatch.setattr(cls, "arun", cls.arun)
    wrap_function_wrapper(
        cls.__module__,
        f"{cls.__name__}.arun",
        async_general_wrap(
            f"{kind}_arun",
            version="test",
            environment="test",
            application_name="test",
            tracer=provider.get_tracer(__name__),
            pricing_info={},
            capture_message_content=False,
            metrics=None,
            disable_metrics=True,
        ),
    )

    async def collect():
        stream = target.arun("hello")
        if inspect.iscoroutine(stream):
            stream.close()
        assert isinstance(stream, AsyncIterator)
        assert [event.content async for event in stream] == ["hello"]
        result = await target.arun("hello", stream=False)
        assert result is not None

    asyncio.run(collect())
    assert len(exporter.get_finished_spans()) == 2
