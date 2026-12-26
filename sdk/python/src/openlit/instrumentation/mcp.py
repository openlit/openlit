"""MCP: requests, on the client and on the server.

The SDK already carries the trace context in ``_meta`` and opens spans, but
without the conventions' names, tool details or metrics. So the spans here are
ours, and the SDK's own span code writes its request id and error code to them.
"""

from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from typing import Any

from opentelemetry.context import attach, detach, get_current, get_value, set_value
from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.semconv._incubating.attributes import mcp_attributes as MCP
from opentelemetry.semconv._incubating.metrics import mcp_metrics
from opentelemetry.semconv.attributes.error_attributes import ERROR_TYPE
from opentelemetry.trace import Span, SpanKind, StatusCode, get_current_span
from opentelemetry.util.genai.utils import object_to_any_value
from wrapt import ObjectProxy, register_post_import_hook

from openlit._chat import get, tool_result
from openlit._integration import (
    DURATION_BUCKETS,
    Call,
    Integration,
    Patch,
    SpanInvocation,
)
from openlit._semconv import RPC_STATUS_CODE

_BUCKETS = (*DURATION_BUCKETS, 120, 300)
_METRIC_ATTRIBUTES = (
    MCP.MCP_METHOD_NAME,
    MCP.MCP_PROTOCOL_VERSION,
    GenAI.GEN_AI_OPERATION_NAME,
    GenAI.GEN_AI_TOOL_NAME,
    GenAI.GEN_AI_PROMPT_NAME,
    RPC_STATUS_CODE,
)
_EXECUTE_TOOL = GenAI.GenAiOperationNameValues.EXECUTE_TOOL.value
_REQUEST_KIND = "openlit.mcp.request_kind"
# By the conventions these are the client's mistakes, so not errors of the server.
_CLIENT_MISTAKES = {"-32700", "-32600", "-32601", "-32602", "-32002"}


def open_span(method: str, tool: str | None = None) -> Span | None:
    """Return the current span if a framework opened it for this MCP request.

    The conventions ask for one span per tool execution, so the request is then
    described there. Frameworks may prefix a tool's name with the server's.
    """
    # Some of our integrations put a stand-in over the current span.
    span = getattr(get_current_span(), "__wrapped__", get_current_span())
    if getattr(span, "kind", SpanKind.SERVER) is SpanKind.SERVER:
        return None
    # By name, because some frameworks only set the attributes at the end.
    if tool and span.name.startswith(_EXECUTE_TOOL):
        return span if span.name.endswith(tool) else None
    return span if span.attributes.get(MCP.MCP_METHOD_NAME) == method else None


class BorrowedSpan(ObjectProxy):
    """A span somebody else ends."""

    def end(self, end_time: int | None = None) -> None:
        """Leave it open."""

    def record_exception(self, *args: Any, **kwargs: Any) -> None:
        """Leave it to the owner, which sees the same exception."""


class _Borrower:
    """A tracer that describes a request on an existing span."""

    def __init__(self, span: Any) -> None:
        self._span = span

    def start_span(self, _name: str, *, attributes: Mapping, **_options: Any) -> Any:
        """Add what the span does not say yet."""
        self._span.set_attributes(
            {k: v for k, v in attributes.items() if k not in self._span.attributes}
        )
        return BorrowedSpan(self._span)


def _is_failure(kind: SpanKind | None, code: str) -> bool:
    return kind is not SpanKind.SERVER or code not in _CLIENT_MISTAKES


class _Request(SpanInvocation):
    """One MCP request or notification."""

    def __init__(self, tracer: Any, name: str, *, kind: SpanKind, **options: Any):
        super().__init__(tracer, name, kind=kind, **options)
        self._kind = kind
        self._context = set_value(_REQUEST_KIND, kind, self._context)

    def fail(self, error: BaseException) -> None:
        """Record a protocol error by its code, not its Python class."""
        code = get(error, "error", "code")
        if code is None and type(error).__name__ == "ValidationError":
            code = -32602  # What the SDK answers. The message can hold user input.
        if code is None or self._finished:
            super().fail(error)
            return
        self.set(RPC_STATUS_CODE, str(code))
        if _is_failure(self._kind, str(code)):
            self.set(ERROR_TYPE, str(code))
            self.span.set_status(StatusCode.ERROR, get(error, "error", "message"))
        self.stop()


class _SDKSpan(ObjectProxy):
    """A span the SDK writes to, by conventions from before they were changed."""

    _self_failed = True

    def set_attributes(self, attributes: Mapping) -> None:
        """Set attributes by their current names."""
        attributes = dict(attributes)
        if code := attributes.pop("rpc.response.status_code", None):
            attributes[RPC_STATUS_CODE] = code
            self._self_failed = _is_failure(getattr(self, "kind", None), code)
            if not self._self_failed:
                attributes.pop(ERROR_TYPE, None)
        self.__wrapped__.set_attributes(attributes)

    def set_status(self, *args: Any, **kwargs: Any) -> None:
        """Set the status, which the SDK does after it has set the code."""
        if self._self_failed:
            self.__wrapped__.set_status(*args, **kwargs)


class _SDKTracer:
    """What the SDK opens its spans with.

    It gets the span that is already open for the request. The few requests
    that do not pass through our patches get one of their own.
    """

    def __init__(self, tracer: Any) -> None:
        self._tracer = tracer

    @contextmanager
    def start_as_current_span(self, name: str, **options: Any) -> Iterator[Span]:
        """Reuse the request's span, or open one."""
        if get_value(_REQUEST_KIND) is options.get("kind"):
            span = get_current_span()
            span.set_attributes(options.get("attributes") or {})
            yield _SDKSpan(span)
            return
        name = name.removeprefix("MCP send ")
        with self._tracer.start_as_current_span(name, **options) as span:
            yield _SDKSpan(span)


def _start(call: Call, kind: SpanKind, method: str, params: Any, version: Any) -> Any:
    name = get(params, "name")
    uri = get(params, "uri")
    attributes = {
        MCP.MCP_METHOD_NAME: method,
        MCP.MCP_PROTOCOL_VERSION: version,
        MCP.MCP_RESOURCE_URI: str(uri) if uri else None,
    }
    tracer = call.integration.tracer
    if method == "tools/call":
        attributes[GenAI.GEN_AI_OPERATION_NAME] = _EXECUTE_TOOL
        attributes[GenAI.GEN_AI_TOOL_NAME] = name
        if call.capture_content:
            attributes[GenAI.GEN_AI_TOOL_CALL_ARGUMENTS] = object_to_any_value(
                get(params, "arguments")
            )
    elif method == "prompts/get":
        attributes[GenAI.GEN_AI_PROMPT_NAME] = name
    else:
        name = None
    tool = name if method == "tools/call" else None
    if kind is SpanKind.CLIENT and (outer := open_span(method, tool)):
        tracer = _Borrower(outer)
    side = "client" if kind is SpanKind.CLIENT else "server"
    return _Request(
        tracer,
        f"{method} {name}" if name else method,
        kind=kind,
        attributes=attributes,
        histogram=call.integration.histogram(
            getattr(mcp_metrics, f"MCP_{side.upper()}_OPERATION_DURATION"),
            f"Duration of MCP requests, as seen by the {side}.",
            _BUCKETS,
        ),
        metric_attributes=_METRIC_ATTRIBUTES,
    )


def _send(call: Call) -> Any:
    request = call.params["request"]
    version = get(call.instance, "protocol_version")
    return _start(call, SpanKind.CLIENT, request.method, request.params, version)


def _discover(call: Call) -> Any:
    version = call.params["version"]
    return _start(call, SpanKind.CLIENT, "server/discover", None, version)


def _receive(call: Call) -> Any:
    # pylint: disable=import-outside-toplevel
    from mcp.shared._otel import extract_trace_context

    context = call.params["ctx"]
    token = attach(extract_trace_context(context.meta) or get_current())
    try:
        return _start(
            call,
            SpanKind.SERVER,
            context.method,
            context.params,
            context.protocol_version,
        )
    finally:
        detach(token)


def _finish(invocation: _Request, result: Any, call: Call) -> None:
    if invocation.attributes[MCP.MCP_METHOD_NAME] != "tools/call":
        return
    if get(result, "isError" if isinstance(result, Mapping) else "is_error"):
        invocation.set(ERROR_TYPE, "_OTHER")
        invocation.span.set_status(StatusCode.ERROR)
    if call.capture_content:
        name = "structuredContent" if isinstance(result, Mapping) else None
        structured = get(result, name or "structured_content")
        invocation.set(
            GenAI.GEN_AI_TOOL_CALL_RESULT,
            object_to_any_value(tool_result(get(result, "content"), structured)),
        )


class MCPInstrumentor(Integration):
    """Records MCP requests and joins client and server in one trace."""

    name = "mcp"
    requires = ("mcp >= 2.3.0",)
    patches = [
        Patch("mcp.client.session", "ClientSession.send_request", _send, _finish),
        Patch("mcp.client.session", "ClientSession.send_discover", _discover),
        Patch(
            "mcp.server._otel", "OpenTelemetryMiddleware.__call__", _receive, _finish
        ),
    ]

    def _instrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from mcp.shared import _otel

        super()._instrument(**kwargs)
        self._sdk_tracer = _otel._tracer
        _otel._tracer = _SDKTracer(self.tracer)
        register_post_import_hook(self._quiet_fastmcp, "fastmcp.client.telemetry")

    def _uninstrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from mcp.shared import _otel

        super()._uninstrument(**kwargs)
        _otel._tracer = self._sdk_tracer

    def _quiet_fastmcp(self, module: Any) -> None:
        """Drop the spans FastMCP's client opens around the SDK's requests."""
        # pylint: disable=import-outside-toplevel
        from fastmcp.telemetry import suppress_fastmcp_telemetry

        def get_tracer(wrapped, _instance, args, kwargs):
            with suppress_fastmcp_telemetry():
                return wrapped(*args, **kwargs)

        if self._patched:  # Emptied by _uninstrument.
            self.wrap(module.__name__, "get_tracer", get_tracer)
