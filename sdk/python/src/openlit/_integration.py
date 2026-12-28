"""The shared base for the integrations OpenTelemetry does not have yet.

An integration is a list of patches. Each names a library method, says how to
start its span and what to read from the result. Everything else happens here,
once: sync, async and streaming calls, errors, and never breaking the app.
"""

import inspect
import logging
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from functools import cached_property, partial, wraps
from importlib import import_module
from timeit import default_timer
from typing import Any, ClassVar, Protocol

from opentelemetry.context import attach, detach, get_value, set_value
from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.instrumentation.utils import is_instrumentation_enabled, unwrap
from opentelemetry.metrics import Histogram, get_meter
from opentelemetry.semconv.attributes.error_attributes import ERROR_TYPE
from opentelemetry.trace import (
    SpanKind,
    Status,
    StatusCode,
    get_tracer,
    set_span_in_context,
)
from opentelemetry.util.genai.handler import TelemetryHandler
from opentelemetry.util.genai.invocation import (
    CLIENT_INFERENCE_CONTEXT_KEY,
    InferenceData,
)
from opentelemetry.util.genai.stream import (
    AsyncStreamWrapper,
    SyncStreamWrapper,
)
from opentelemetry.util.genai.utils import fq_exception_type, get_signature
from wrapt import (
    ObjectProxy,
    register_post_import_hook,
    wrap_function_wrapper,
)

logger = logging.getLogger(__name__)

# What the GenAI conventions advise for the duration of an operation, in seconds.
DURATION_BUCKETS = (0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60)


def error_code(error: Any) -> str | None:
    """Return the name a provider gave an error, which is the same in every SDK."""
    for name in ("code", "type"):
        code = getattr(error, name, None)
        if isinstance(code, str) and code:
            return code
    return None


class Invocation(Protocol):
    """What the wrapper needs from an operation in progress."""

    # pylint: disable=missing-function-docstring
    def activate(self) -> Any: ...
    def stop(self) -> None: ...
    def fail(self, error: BaseException) -> None: ...


class StreamReader(Protocol):
    """Collects a stream's chunks, then puts the result on the invocation.

    A reader with an attribute ``has_output`` sets it to True in ``add`` for a chunk
    that brings some. Others, such as one with only the usage, are then not timed.
    """

    # pylint: disable=missing-function-docstring
    def add(self, chunk: Any) -> None: ...
    def finish(self, invocation: Any) -> None: ...


@dataclass(eq=False)
class Call:
    """One call to a patched method."""

    integration: "Integration"
    wrapped: Callable[..., Any]
    instance: Any
    args: tuple[Any, ...]
    kwargs: dict[str, Any]
    # What the method returned, when that is a stream.
    stream: Any = None

    @property
    def handler(self) -> TelemetryHandler:
        """Starts GenAI operations."""
        return self.integration.handler

    @property
    def capture_content(self) -> bool:
        """Whether messages, arguments and results should be collected."""
        return self.integration.capture_content

    @cached_property
    def params(self) -> Mapping[str, Any]:
        """Every argument by name, however it was passed."""
        if not self.args:
            return self.kwargs
        try:
            signature = get_signature(self.wrapped)
            values = dict(signature.bind_partial(*self.args, **self.kwargs).arguments)
        except (TypeError, ValueError):
            return self.kwargs
        for name, parameter in signature.parameters.items():
            if parameter.kind is parameter.VAR_KEYWORD:
                values.update(values.pop(name, {}))
        return values

    def span(self, name: str, **options: Any) -> "SpanInvocation":
        """Start a span for something that is not a GenAI operation."""
        return SpanInvocation(self.integration.tracer, name, **options)


@dataclass(frozen=True)
class Patch:
    """How to record one library method.

    ``start`` returns the invocation, or None to leave this call alone.
    ``finish`` reads the result. ``stream`` builds the reader for a result that
    arrives in chunks; without one, a stream is passed through and only timed.
    """

    module: str
    method: str
    start: Callable[[Call], Any]
    finish: Callable[[Any, Any, Call], None] | None = None
    stream: Callable[[Call], StreamReader] | None = None


def outermost(start: Callable[[Call], Any]) -> Callable[[Call], Any]:
    """Make a ``start`` leave alone the calls a library makes to itself.

    When one patched method is built on another, the app's one call then gives
    one span. The invocation carries the mark in its own context.
    """

    @wraps(start)
    def start_once(call: Call) -> Any:
        key = f"openlit-inside-{call.integration.name}"
        if get_value(key):
            return None
        token = attach(set_value(key, True))
        try:
            return start(call)
        finally:
            detach(token)

    return start_once


class Integration(BaseInstrumentor):
    """Base class for OpenLIT's own instrumentations."""

    # Instrumentation scope, "openlit.instrumentation.<name>".
    name: str
    requires: tuple[str, ...] = ()
    patches: ClassVar[Iterable[Patch]] = ()
    # Patch each module when the app imports it, for libraries that load their
    # parts late. Otherwise patching would load the parts an app never uses.
    lazy: ClassVar[bool] = False

    def instrumentation_dependencies(self) -> Collection[str]:
        return self.requires

    def _instrument(self, **kwargs: Any) -> None:
        scope = f"openlit.instrumentation.{self.name}"
        self.handler = TelemetryHandler(
            tracer_provider=kwargs.get("tracer_provider"),
            meter_provider=kwargs.get("meter_provider"),
            logger_provider=kwargs.get("logger_provider"),
            completion_hook=kwargs.get("completion_hook"),
            content_capturing_mode=kwargs.get("content_capturing_mode"),
            instrumentation_scope_name=scope,
        )
        self.tracer = get_tracer(scope, tracer_provider=kwargs.get("tracer_provider"))
        self.meter = get_meter(scope, meter_provider=kwargs.get("meter_provider"))
        self.capture_content = self.handler.should_capture_content()
        self.options = kwargs
        self._histograms: dict[str, Histogram] = {}
        self._patched: list[tuple[str, str]] = []
        for patch in self.patches:
            if self.lazy:
                register_post_import_hook(self._when_imported(patch), patch.module)
            else:
                self.wrap(patch.module, patch.method, _wrapper(self, patch))

    def _when_imported(self, patch: Patch) -> Callable[[Any], None]:
        session = self._patched

        def hook(_module: Any) -> None:
            # A hook cannot be removed, so one left from before uninstrument()
            # must do nothing.
            if self._patched is session:
                self.wrap(patch.module, patch.method, _wrapper(self, patch))

        return hook

    def histogram(
        self, name: str, description: str, buckets: Sequence[float]
    ) -> Histogram:
        """Return a duration histogram, creating it on first use."""
        if name not in self._histograms:
            self._histograms[name] = self.meter.create_histogram(
                name,
                unit="s",
                description=description,
                explicit_bucket_boundaries_advisory=buckets,
            )
        return self._histograms[name]

    def wrap(self, module: str, method: str, wrapper: Callable[..., Any]) -> bool:
        """Wrap ``module``'s ``method``, skipping what this version lacks."""
        try:
            wrap_function_wrapper(module, method, wrapper)
        except (ImportError, AttributeError) as error:
            logger.debug("%s: cannot patch %s.%s: %s", self.name, module, method, error)
            return False
        self._patched.append((module, method))
        return True

    def _uninstrument(self, **kwargs: Any) -> None:
        for module, method in self._patched:
            parent, _, attribute = method.rpartition(".")
            target = import_module(module)
            for part in filter(None, parent.split(".")):
                target = getattr(target, part)
            unwrap(target, attribute)
        self._patched = []


def _wrapper(integration: Integration, patch: Patch) -> Callable[..., Any]:
    def begin(wrapped, instance, args, kwargs):
        if not is_instrumentation_enabled():
            return None, None
        call = Call(integration, wrapped, instance, args, kwargs)
        try:
            return call, patch.start(call)
        except Exception:  # pylint: disable=broad-except
            _log_failure(patch, "start")
            return call, None

    async def run_async(wrapped, instance, args, kwargs):
        call, invocation = begin(wrapped, instance, args, kwargs)
        if invocation is None:
            return await wrapped(*args, **kwargs)
        with invocation.activate():
            result = await wrapped(*args, **kwargs)
        return _complete(patch, call, invocation, result, is_async=True)

    async def resume(call, invocation, awaitable):
        with invocation.activate():
            result = await awaitable
        return _complete(patch, call, invocation, result, is_async=True)

    def wrapper(wrapped, instance, args, kwargs):
        if inspect.iscoroutinefunction(wrapped):
            return run_async(wrapped, instance, args, kwargs)
        call, invocation = begin(wrapped, instance, args, kwargs)
        if invocation is None:
            return wrapped(*args, **kwargs)
        with invocation.activate():
            result = wrapped(*args, **kwargs)
        if inspect.isawaitable(result):
            if hasattr(result, "__aiter__"):
                return _AsyncPage(result, invocation, partial(resume, call, invocation))
            return resume(call, invocation, result)
        return _complete(patch, call, invocation, result)

    return wrapper


def _complete(
    patch: Patch, call: Call, invocation: Any, result: Any, is_async: bool = False
) -> Any:
    """Finish the invocation, or hand it to a wrapper when the result streams."""
    kind = type(result)
    if hasattr(kind, "__anext__") or hasattr(kind, "__next__"):
        call.stream = result
        reader = patch.stream(call) if patch.stream else None
        # Some libraries use one class for both; the call says which is meant.
        if hasattr(kind, "__anext__") and (is_async or not hasattr(kind, "__next__")):
            return AsyncStream(result, invocation, reader)
        return SyncStream(result, invocation, reader)
    if patch.finish is not None:
        try:
            patch.finish(invocation, result, call)
        except Exception:  # pylint: disable=broad-except
            _log_failure(patch, "finish")
    invocation.stop()
    return result


def _log_failure(patch: Patch, step: str) -> None:
    logger.debug("Could not %s %s", step, patch.method, exc_info=True)


class _StreamHooks:
    """The telemetry half of both stream wrappers."""

    def _execution_context(self):
        return self._self_invocation.activate()

    def _process_chunk(self, chunk: Any) -> None:
        reader = self._self_stream_reader
        if reader is None:
            return
        counts = hasattr(reader, "has_output")
        if counts:
            reader.has_output = False
        try:
            reader.add(chunk)
        except Exception:  # pylint: disable=broad-except
            logger.debug("Could not read a stream chunk", exc_info=True)
        # Read by _upstream.py, which leaves such a chunk out of the timing.
        self._self_invocation.openlit_empty_chunk = counts and not reader.has_output

    def _read_result(self) -> None:
        if self._self_stream_reader is None:
            return
        try:
            self._self_stream_reader.finish(self._self_invocation)
        except Exception:  # pylint: disable=broad-except
            logger.debug("Could not read a stream", exc_info=True)

    def _on_stream_end(self) -> None:
        self._read_result()
        self._self_invocation.stop()

    def _on_stream_error(self, error: BaseException) -> None:
        self._read_result()
        self._self_invocation.fail(error)


class SyncStream(_StreamHooks, SyncStreamWrapper):
    """Times a stream and records its result when it ends."""

    def __init__(self, stream: Any, invocation: Any, reader: StreamReader | None):
        self._self_stream_reader = reader
        super().__init__(stream, invocation)

    def close(self) -> None:
        self._close_with(getattr(self._self_stream, "close", lambda: None))


class AsyncStream(_StreamHooks, AsyncStreamWrapper):
    """Times an async stream and records its result when it ends."""

    def __init__(self, stream: Any, invocation: Any, reader: StreamReader | None):
        self._self_stream_reader = reader
        super().__init__(stream, invocation)


class _AsyncPage(ObjectProxy):
    """A page of results that can be awaited, or looped over directly."""

    def __init__(self, page: Any, invocation: Any, resume: Callable[..., Any]):
        super().__init__(page)
        self._self_invocation = invocation
        self._self_resume = resume

    def __await__(self):
        return self._self_resume(self.__wrapped__).__await__()

    def __aiter__(self):
        return AsyncStream(aiter(self.__wrapped__), self._self_invocation, None)


class NativeCall:
    """Marks a model call the library records itself.

    Some libraries emit good GenAI spans on their own. Return this from the
    ``start`` of a patch around their model call, and a provider client running
    underneath (OpenAI, say) will not record the same call a second time.
    """

    @contextmanager
    def activate(self):
        """Mark the model call as recorded inside the block."""
        token = attach(set_value(CLIENT_INFERENCE_CONTEXT_KEY, InferenceData()))
        try:
            yield
        finally:
            detach(token)

    def stop(self) -> None:
        """The library ends its own span."""

    def fail(self, error: BaseException) -> None:
        """The library records its own errors."""


class SpanInvocation:
    """An operation the GenAI handler has no type for, such as a database query."""

    def __init__(
        self,
        tracer: Any,
        name: str,
        *,
        kind: SpanKind = SpanKind.CLIENT,
        attributes: Mapping[str, Any] | None = None,
        histogram: Histogram | None = None,
        metric_attributes: Iterable[str] = (),
    ) -> None:
        self.attributes = {
            key: value for key, value in (attributes or {}).items() if value is not None
        }
        self.span = tracer.start_span(name, kind=kind, attributes=self.attributes)
        self._context = set_span_in_context(self.span)
        self._histogram = histogram
        self._metric_attributes = tuple(metric_attributes)
        self._started = default_timer()
        self._finished = False

    def set(self, key: str, value: Any) -> None:
        """Set an attribute, unless there is no value."""
        if value is not None:
            self.attributes[key] = value
            self.span.set_attribute(key, value)

    @contextmanager
    def activate(self):
        """Make the span current inside the block, and fail it on an error."""
        token = None if self._finished else attach(self._context)
        try:
            yield
        except (StopIteration, StopAsyncIteration):
            raise
        except BaseException as error:
            self.fail(error)
            raise
        finally:
            if token is not None:
                detach(token)

    def stop(self) -> None:
        """End the span."""
        if self._finished:
            return
        self._finished = True
        if self._histogram is not None:
            self._histogram.record(
                default_timer() - self._started,
                {
                    key: self.attributes[key]
                    for key in (*self._metric_attributes, ERROR_TYPE)
                    if key in self.attributes
                },
                self._context,
            )
        self.span.end()

    def fail(self, error: BaseException) -> None:
        """End the span with an error."""
        if self._finished:
            return
        self.set(ERROR_TYPE, error_code(error) or fq_exception_type(error))
        self.span.record_exception(error)
        self.span.set_status(Status(StatusCode.ERROR, str(error)))
        self.stop()
