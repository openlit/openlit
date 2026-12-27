"""Attributes, sessions and agent versions scoped to a block of code.

Values live on the OpenTelemetry context, so they follow the trace through
async code and instrumented threads without any state of our own.
"""

import inspect
from collections.abc import Callable, Mapping
from contextlib import ContextDecorator
from functools import wraps
from typing import Any

from opentelemetry.context import (
    Context,
    attach,
    create_key,
    detach,
    get_value,
    set_value,
)
from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI

from openlit._upstream import with_conversation_id

ATTRIBUTES_KEY = create_key("openlit.attributes")


def scoped_attributes(context: Context | None = None) -> Mapping[str, Any]:
    """Return the attributes set by the enclosing blocks."""
    return get_value(ATTRIBUTES_KEY, context) or {}  # type: ignore[return-value]


class _Scope(ContextDecorator):
    """A ``with`` block that also decorates sync and async functions."""

    def __init__(self, build: Callable[[], Context]) -> None:
        self._build = build
        self._tokens: list[Any] = []

    def __enter__(self) -> None:
        self._tokens.append(attach(self._build()))

    def __exit__(self, *_: object) -> None:
        detach(self._tokens.pop())

    def _recreate_cm(self) -> "_Scope":
        return _Scope(self._build)

    def __call__(self, func):
        if not inspect.iscoroutinefunction(func):
            return super().__call__(func)

        @wraps(func)
        async def wrapper(*args, **kwargs):
            with self._recreate_cm():
                return await func(*args, **kwargs)

        return wrapper


def _with(values: Mapping[str, Any], context: Context | None = None) -> Context:
    values = {key: value for key, value in values.items() if value is not None}
    return set_value(ATTRIBUTES_KEY, {**scoped_attributes(context), **values}, context)


def attributes(values: Mapping[str, Any] | None = None, /, **kwargs: Any) -> _Scope:
    """Add attributes to every span and event created inside the block.

    Also works as a decorator. Nested blocks add to the outer ones::

        with openlit.attributes(team="search", customer="acme"):
            client.chat.completions.create(...)

        @openlit.attributes({"user.id": "u1"})
        async def handler(): ...
    """
    merged = {**(values or {}), **kwargs}
    return _Scope(lambda: _with(merged))


def session(session_id: str) -> _Scope:
    """Record ``session_id`` as ``gen_ai.conversation.id`` inside the block.

    Frameworks that already have a conversation or thread id report it on their
    own. OpenLIT never makes one up: the GenAI conventions rule that out.
    """
    return _Scope(
        lambda: _with(
            {GenAI.GEN_AI_CONVERSATION_ID: session_id}, with_conversation_id(session_id)
        )
    )


def agent_version(version: str) -> _Scope:
    """Record your own label as ``gen_ai.agent.version`` inside the block.

    The automatic ``openlit.agent.version_hash`` is recorded either way.
    """
    return attributes({GenAI.GEN_AI_AGENT_VERSION: version})
