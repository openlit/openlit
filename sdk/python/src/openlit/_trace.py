"""Manual tracing for your own functions."""

import inspect
import json
import logging
from collections.abc import Callable, Mapping
from contextlib import contextmanager
from functools import partial, wraps
from typing import Any

from opentelemetry import trace as otel
from opentelemetry.semconv.attributes.code_attributes import CODE_FUNCTION_NAME
from opentelemetry.trace import Span, SpanKind

from openlit._integration import SpanInvocation, SyncStream
from openlit._semconv import (
    OPENLIT_FUNCTION_ARGS,
    OPENLIT_FUNCTION_KWARGS,
    OPENLIT_FUNCTION_RESULT,
)

logger = logging.getLogger(__name__)

# Set by init(): whether to record values.
settings = {"capture": True}


def _set_value(span: Span, key: str, value: Any) -> None:
    """Record a value: text as it is, anything else as JSON.

    It is not shortened here but by the processor, after redaction.
    """
    if value is None or not settings["capture"] or not span.is_recording():
        return
    try:
        span.set_attribute(key, value if isinstance(value, str) else _to_json(value))
    except Exception:  # The value's own code, which can do anything.
        logger.debug("Could not record %s", key, exc_info=True)


def _to_json(value: Any) -> str:
    try:
        return json.dumps(value, default=str, ensure_ascii=False, separators=(",", ":"))
    except (TypeError, ValueError, RecursionError):
        return str(value)  # Holds something JSON has no form for.


def _start(name: str, attributes: Mapping[str, Any] | None = None) -> SpanInvocation:
    tracer = otel.get_tracer("openlit")
    return SpanInvocation(tracer, name, kind=SpanKind.INTERNAL, attributes=attributes)


@contextmanager
def _running(invocation: SpanInvocation):
    try:
        with invocation.activate():
            yield invocation.span
    finally:
        invocation.stop()


def _function_of(wrapped: Callable[..., Any]) -> tuple[Any, str]:
    """Return the function that a callable runs, and a name for its span.

    A partial or an object with a ``__call__`` has neither a name nor a kind.
    """
    function = inspect.unwrap(wrapped)
    while isinstance(function, partial):
        function = inspect.unwrap(function.func)
    if hasattr(function, "__qualname__"):
        return function, getattr(wrapped, "__name__", function.__name__)
    kind = type(function)
    return inspect.unwrap(kind.__call__), kind.__name__


def _full_name(function: Any) -> str:
    module = getattr(function, "__module__", None)
    name = getattr(function, "__qualname__", type(function).__qualname__)
    return f"{module}.{name}" if module else name


def trace(wrapped: Callable[..., Any]) -> Callable[..., Any]:
    """Decorate a function to record each call as a span.

    It can be sync or async, and also a generator. Then the span lasts until the
    generator has finished, and what it yields is not recorded. Other callables,
    such as a ``functools.partial``, are named after the function they run.
    """
    if not callable(wrapped):
        raise TypeError(f"@trace needs a callable, got {type(wrapped).__name__}")

    function, name = _function_of(wrapped)
    named = wrapped if hasattr(wrapped, "__qualname__") else function
    attributes = {CODE_FUNCTION_NAME: _full_name(named)}

    def start(args, kwargs):
        invocation = _start(name, attributes)
        _set_value(invocation.span, OPENLIT_FUNCTION_ARGS, args)
        _set_value(invocation.span, OPENLIT_FUNCTION_KWARGS, kwargs or None)
        return invocation

    if inspect.iscoroutinefunction(function):

        @wraps(wrapped)
        async def async_wrapper(*args, **kwargs):
            with _running(start(args, kwargs)) as span:
                result = await wrapped(*args, **kwargs)
                _set_value(span, OPENLIT_FUNCTION_RESULT, result)
                return result

        return async_wrapper

    if inspect.isgeneratorfunction(function):

        @wraps(wrapped)
        def generator_wrapper(*args, **kwargs):
            invocation = start(args, kwargs)
            generator = wrapped(*args, **kwargs)
            # Makes the span current only while the function runs, not its caller.
            return (yield from SyncStream(generator, invocation, None))

        return generator_wrapper

    if inspect.isasyncgenfunction(function):

        @wraps(wrapped)
        async def async_generator_wrapper(*args, **kwargs):
            invocation = start(args, kwargs)
            generator = wrapped(*args, **kwargs)
            # What "yield from" does, which async generators do not have.
            step = generator.asend(None)
            try:
                while True:
                    with invocation.activate():
                        item = await step
                    try:
                        step = generator.asend((yield item))
                    except GeneratorExit:
                        with invocation.activate():
                            await generator.aclose()
                        raise
                    except BaseException as error:  # pylint: disable=broad-except
                        step = generator.athrow(error)
            except StopAsyncIteration:
                pass
            finally:
                invocation.stop()

        return async_generator_wrapper

    @wraps(wrapped)
    def wrapper(*args, **kwargs):
        with _running(start(args, kwargs)) as span:
            result = wrapped(*args, **kwargs)
            _set_value(span, OPENLIT_FUNCTION_RESULT, result)
            return result

    return wrapper


class TracedSpan:
    """The span opened by ``start_trace``."""

    def __init__(self, span: Span) -> None:
        self._span = span

    def set_result(self, result: Any) -> None:
        """Record what the block produced."""
        _set_value(self._span, OPENLIT_FUNCTION_RESULT, result)

    def set_metadata(self, metadata: Mapping[str, Any]) -> None:
        """Add your own attributes to the span."""
        self._span.set_attributes(metadata)


@contextmanager
def start_trace(name: str):
    """Record a block as a span. Calls made inside it appear beneath it."""
    with _running(_start(name)) as span:
        yield TracedSpan(span)
