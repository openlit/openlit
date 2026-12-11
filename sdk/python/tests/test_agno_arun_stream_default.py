# pylint: disable=missing-function-docstring,import-outside-toplevel
"""Regression tests for Agno's default asynchronous streaming mode."""

import asyncio
import inspect
from collections.abc import AsyncIterator
from contextlib import aclosing

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from wrapt import wrap_function_wrapper

from openlit._config import OpenlitConfig
from openlit.instrumentation.agno.async_agno import async_general_wrap


@pytest.fixture(name="instrumented_arun")
def _instrumented_arun(monkeypatch, kind):
    pytest.importorskip("agno")
    from agno.agent import Agent
    from agno.models.openai import OpenAIChat
    from agno.team import Team

    monkeypatch.setattr(OpenlitConfig, "disable_events", True, raising=False)
    monkeypatch.setattr(OpenlitConfig, "custom_span_attributes", {}, raising=False)
    provider = TracerProvider()
    exporter = InMemorySpanExporter()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer = provider.get_tracer(__name__)

    agent = Agent(model=OpenAIChat(id="test"), name="helper", stream=True)
    if kind == "agent":
        cls = Agent
        target = agent
    else:
        cls = Team
        target = Team(
            members=[agent], model=OpenAIChat(id="test"), name="helper", stream=True
        )

    async def _arun(*args, **kwargs):
        return kwargs["run_response"]

    wrapper = async_general_wrap(
        f"{kind}_arun",
        version="test",
        environment="test",
        application_name="test",
        tracer=tracer,
        pricing_info={},
        capture_message_content=False,
        metrics=None,
        disable_metrics=True,
    )
    # Keep Agno's public dispatch and substitute offline execution handlers.
    def install(_arun_stream):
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
        return target, exporter, tracer

    yield install
    provider.shutdown()


@pytest.mark.parametrize("kind", ["agent", "team"])
@pytest.mark.parametrize("change_default", [False, True])
def test_arun_inherits_stream_default(instrumented_arun, change_default):
    from agno.run.agent import RunContentEvent

    async def _arun_stream(*args, **kwargs):
        yield RunContentEvent(content="hello")

    target, exporter, _ = instrumented_arun(_arun_stream)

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


@pytest.mark.parametrize("kind", ["agent", "team"])
def test_arun_failed_stream_records_error(instrumented_arun):
    from agno.run.agent import RunContentEvent

    async def _arun_stream(*args, **kwargs):
        yield RunContentEvent(content="hello")
        raise RuntimeError("stream failed")

    target, exporter, _ = instrumented_arun(_arun_stream)

    async def collect():
        stream = target.arun("hello")
        assert (await anext(stream)).content == "hello"
        with pytest.raises(RuntimeError, match="stream failed"):
            await anext(stream)

    asyncio.run(collect())
    (span,) = exporter.get_finished_spans()
    assert span.status.status_code is trace.StatusCode.ERROR
    assert span.attributes["error.type"] == "RuntimeError"


@pytest.mark.parametrize("kind", ["agent", "team"])
def test_arun_stream_restores_consumer_context(instrumented_arun):
    from agno.agent import Agent
    from agno.run.agent import RunContentEvent
    from openlit.instrumentation.agno.utils import (
        _agno_parent_agent,
        _current_agent_model_info,
    )

    def current_agent_context():
        return _agno_parent_agent.get(), _current_agent_model_info.get()

    async def _arun_stream(*args, **kwargs):
        with tracer.start_as_current_span("stream work"):
            pass
        if isinstance(target, Agent):
            assert _agno_parent_agent.get() is target
        yield RunContentEvent(content="hello")

    target, exporter, tracer = instrumented_arun(_arun_stream)

    async def collect():
        previous = current_agent_context()
        with tracer.start_as_current_span("caller"):
            async with aclosing(target.arun("hello")) as stream:
                assert (await anext(stream)).content == "hello"
                assert current_agent_context() == previous
                with tracer.start_as_current_span("consumer work"):
                    pass

    asyncio.run(collect())
    finished = {span.name: span for span in exporter.get_finished_spans()}
    (invocation,) = (
        span for span in finished.values() if span.name.startswith("invoke_")
    )
    assert finished["stream work"].parent.span_id == invocation.context.span_id
    assert finished["consumer work"].parent.span_id == finished["caller"].context.span_id


@pytest.mark.parametrize("kind", ["agent", "team"])
@pytest.mark.parametrize("cross_task", [False, True])
def test_arun_forwards_early_close(instrumented_arun, cross_task):
    from agno.run.agent import RunContentEvent

    closed = False

    async def _arun_stream(*args, **kwargs):
        nonlocal closed
        try:
            yield RunContentEvent(content="hello")
        finally:
            closed = True

    target, exporter, _ = instrumented_arun(_arun_stream)

    async def collect():
        stream = target.arun("hello")
        if cross_task:
            assert (await asyncio.create_task(anext(stream))).content == "hello"
            await asyncio.create_task(stream.aclose())
        else:
            assert (await anext(stream)).content == "hello"
            await stream.aclose()
        assert closed

    asyncio.run(collect())
    (span,) = exporter.get_finished_spans()
    assert span.status.status_code is trace.StatusCode.OK
