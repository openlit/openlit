# pylint: disable=redefined-outer-name
"""Reusing ``ClaudeAgentOptions`` must not accumulate tracing hooks.

``_inject_hooks`` used to append its callbacks to the caller's
``options.hooks`` in place. A second ``query()`` with the same options then
ran the first query's callbacks too, exporting duplicate tool spans under a
finished trace. The hooks are now injected into a copy.
"""

import sys
import types
from dataclasses import dataclass, field

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from openlit._config import OpenlitConfig
from openlit.instrumentation.claude_agent_sdk.claude_agent_sdk import (
    wrap_connect,
    wrap_query,
    wrap_receive_response,
)

HOOK_EVENTS = (
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "SubagentStart",
    "SubagentStop",
)


@dataclass
class _FakeHookMatcher:
    matcher: str | None = None
    hooks: list = field(default_factory=list)


@dataclass
class _FakeOptions:
    hooks: dict | None = None
    model: str | None = "claude-test"


@pytest.fixture
def fake_sdk(monkeypatch):
    """Minimal ``claude_agent_sdk.types`` with only ``HookMatcher``."""
    package = types.ModuleType("claude_agent_sdk")
    types_module = types.ModuleType("claude_agent_sdk.types")
    types_module.HookMatcher = _FakeHookMatcher
    types_module.ClaudeAgentOptions = _FakeOptions
    package.types = types_module
    monkeypatch.setitem(sys.modules, "claude_agent_sdk", package)
    monkeypatch.setitem(sys.modules, "claude_agent_sdk.types", types_module)


def _tracer_and_exporter():
    OpenlitConfig.reset_to_defaults()
    exporter = InMemorySpanExporter()
    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    return tracer_provider.get_tracer("test-claude-hooks"), exporter


def _wrapper(tracer):
    return wrap_query(
        "test-version",
        "test-env",
        "test-app",
        tracer,
        {},
        False,
        None,
        True,
    )


def _connect_wrapper(tracer):
    return wrap_connect(
        "test-version",
        "test-env",
        "test-app",
        tracer,
        {},
        False,
        None,
        True,
    )


def _receive_wrapper(tracer):
    return wrap_receive_response(
        "test-version",
        "test-env",
        "test-app",
        tracer,
        {},
        False,
        None,
        True,
    )


def _user_hook(*_args, **_kwargs):
    return {}


async def _run_query(wrapper, options, captured):
    async def wrapped(*_args, **kwargs):
        captured.append(kwargs["options"])
        for _ in ():  # pragma: no cover - makes this an async generator
            yield

    return [
        message
        async for message in wrapper(wrapped, None, (), {"prompt": "hi", "options": options})
    ]


@pytest.mark.asyncio
async def test_reusing_options_does_not_accumulate_instrumentation_hooks(
    fake_sdk,
):
    """Reusing one options object gives each query a distinct instrumented copy."""
    tracer, _ = _tracer_and_exporter()
    wrapper = _wrapper(tracer)
    user_matcher = _FakeHookMatcher(hooks=[_user_hook])
    options = _FakeOptions(hooks={"PreToolUse": [user_matcher]})
    captured = []

    await _run_query(wrapper, options, captured)
    await _run_query(wrapper, options, captured)

    # The caller-owned options keep exactly their original hooks.
    assert options.hooks["PreToolUse"] == [user_matcher]
    assert set(options.hooks) == {"PreToolUse"}

    # Each query got its own copy with the instrumentation hooks added once.
    assert captured[0] is not options
    assert captured[1] is not options
    assert captured[0] is not captured[1]
    for injected in captured:
        assert len(injected.hooks["PreToolUse"]) == 2
        for event in HOOK_EVENTS:
            assert event in injected.hooks
            expected = 2 if event == "PreToolUse" else 1
            assert len(injected.hooks[event]) == expected


@pytest.mark.asyncio
async def test_positional_options_are_replaced_in_place(fake_sdk):
    """``query(prompt, options)`` must not also receive an ``options`` keyword."""
    tracer, _ = _tracer_and_exporter()
    wrapper = _wrapper(tracer)
    options = _FakeOptions()
    seen = []

    async def wrapped(*args, **kwargs):
        seen.append((args, kwargs))
        for _ in ():  # pragma: no cover - makes this an async generator
            yield

    async for _message in wrapper(wrapped, None, ("hi", options), {}):
        pass

    args, kwargs = seen[0]
    assert kwargs == {}
    assert len(args) == 2
    assert args[1] is not options
    assert options.hooks is None


@pytest.mark.asyncio
async def test_connect_injects_hooks_before_client_connects(fake_sdk):
    """Hooks must reach the options the client uses when it connects."""

    tracer, _ = _tracer_and_exporter()
    connect = _connect_wrapper(tracer)
    receive = _receive_wrapper(tracer)
    options = _FakeOptions()
    instance = types.SimpleNamespace(options=options)
    seen = {}

    async def connect_wrapped(*_args, **_kwargs):
        seen["options"] = instance.options

    await connect(connect_wrapped, instance, (), {})

    assert seen["options"] is not options
    assert options.hooks is None
    assert len(seen["options"].hooks["PreToolUse"]) == 1
    tracker = instance._openlit_tool_tracker
    parent_before = tracker._parent_span

    async def receive_wrapped(*_args, **_kwargs):
        for _ in ():  # pragma: no cover - makes this an async generator
            yield

    messages = [msg async for msg in receive(receive_wrapped, instance, (), {})]

    assert messages == []
    assert tracker._parent_span is not parent_before
