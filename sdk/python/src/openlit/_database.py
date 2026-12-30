"""Records database calls, following the OpenTelemetry database conventions."""

import json
from collections.abc import Callable, Iterable, Mapping, Sized
from typing import Any

from opentelemetry.semconv._incubating.attributes import db_attributes as DB
from opentelemetry.semconv.attributes.server_attributes import (
    SERVER_ADDRESS,
    SERVER_PORT,
)
from opentelemetry.semconv.metrics.db_metrics import DB_CLIENT_OPERATION_DURATION

from openlit._chat import server
from openlit._integration import Call, SpanInvocation, outermost

_BUCKETS = (0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10)
_METRIC_ATTRIBUTES = (
    DB.DB_SYSTEM_NAME,
    DB.DB_OPERATION_NAME,
    DB.DB_COLLECTION_NAME,
    DB.DB_NAMESPACE,
    SERVER_ADDRESS,
    SERVER_PORT,
)


def start_query(
    system: str,
    operation: str,
    describe: Callable[[Call], Mapping[str, Any]] = lambda _call: {},
) -> Callable[[Call], SpanInvocation]:
    """Build the ``start`` of a database patch.

    ``describe`` returns what is specific to a call, keyed by the names in
    ``opentelemetry.semconv``'s database attributes. None values are dropped.
    A method built on another patched one gives a single span.
    """

    def start(call: Call) -> SpanInvocation:
        attributes = {
            DB.DB_SYSTEM_NAME: system,
            DB.DB_OPERATION_NAME: operation,
            **describe(call),
        }
        target = attributes.get(DB.DB_COLLECTION_NAME) or attributes.get(
            DB.DB_NAMESPACE
        )
        return call.span(
            f"{operation} {target}" if target else operation,
            attributes=attributes,
            histogram=call.integration.histogram(
                DB_CLIENT_OPERATION_DURATION,
                "Duration of database client operations.",
                _BUCKETS,
            ),
            metric_attributes=_METRIC_ATTRIBUTES,
        )

    return outermost(start)


def batch_size(items: Any) -> int | None:
    """Return a batch's size. The conventions leave single items out."""
    size = len(items) if isinstance(items, Sized) and not isinstance(items, str) else 0
    return size if size > 1 else None


def rows(count: Callable[[Any], Any]) -> Callable[[SpanInvocation, Any, Call], None]:
    """Build the ``finish`` of a query, given how to count what it returned."""

    def finish(invocation: SpanInvocation, response: Any, _call: Call) -> None:
        invocation.set(DB.DB_RESPONSE_RETURNED_ROWS, count(response))

    return finish


def server_attributes(url: Any) -> dict[str, Any]:
    """Return the server attributes for a base URL."""
    found = server(url)
    return {
        SERVER_ADDRESS: found.get("server_address"),
        SERVER_PORT: found.get("server_port"),
    }


def query_parameters(call: Call, names: Iterable[str]) -> dict[str, str]:
    """Return the named arguments, when the app asked for query parameters."""
    if not call.integration.options.get("capture_parameters"):
        return {}
    return {
        f"{DB.DB_QUERY_PARAMETER_TEMPLATE}.{name}": (
            value
            if isinstance(value, str)
            else json.dumps(value, separators=(",", ":"), default=str)
        )
        for name in names
        if (value := call.params.get(name)) is not None
    }
