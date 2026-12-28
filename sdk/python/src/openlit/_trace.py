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


def _runs(function: Any) -> Any:
    """Return what a call runs: for an object, the ``__call__`` of its class."""
    if inspect.isroutine(function) or inspect.isclass(function):
        return function
    return type(function).__call__


def _is_async_or_generator(function: Any) -> bool:
    function = _runs(function)
    return (
        inspect.iscoroutinefunction(function)
        or inspect.isgeneratorfunction(function)
        or inspect.isasyncgenfunction(function)
    )


def _function_of(wrapped: Callable[..., Any]) -> Any:
    """Return the function that tells whether a call is async or a generator.

    That is the first one that is either, below any decorators and partials.
    """
    function = inspect.unwrap(wrapped, stop=_is_async_or_generator)
    while isinstance(function, partial):
        function = inspect.unwrap(function.func, stop=_is_async_or_generator)
    return _runs(function)


def _names_of(wrapped: Callable[..., Any]) -> tuple[str, str]:
    """Return the name of a callable, and its full name.

    Partials and objects have none, unless a decorator gave them one.
    """
    while True:
        name = getattr(wrapped, "__name__", None)
        full_name = getattr(wrapped, "__qualname__", None)
        if name and full_name:
            module = getattr(wrapped, "__module__", None)
            return name, f"{module}.{full_name}" if module else full_name
        if not isinstance(wrapped, partial):
            kind = type(wrapped)
            name = f"{kind.__module__}.{kind.__qualname__}.__call__"
            return kind.__name__, name
        wrapped = wrapped.func


def trace(wrapped: Callable[..., Any]) -> Callable[..., Any]:
    """Decorate a function to record each call as a span.

    It can be sync or async, and also a generator. Then the span lasts until the
    generator has finished, and what it yields is not recorded. Other callables,
    such as a ``functools.partial``, are named after the function they run.
    """
    if not callable(wrapped):
        raise TypeError(f"@trace needs a callable, got {type(wrapped).__name__}")

    function = _function_of(wrapped)
    name, full_name = _names_of(wrapped)
    attributes = {CODE_FUNCTION_NAME: full_name}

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
