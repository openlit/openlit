"""Records memory operations, following the GenAI memory conventions."""

from collections.abc import Callable, Iterable, Mapping
from typing import Any

from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.semconv._incubating.metrics.gen_ai_metrics import (
    GEN_AI_CLIENT_OPERATION_DURATION,
)
from opentelemetry.semconv.attributes.server_attributes import (
    SERVER_ADDRESS,
    SERVER_PORT,
)
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._chat import text
from openlit._integration import (
    DURATION_BUCKETS,
    Call,
    SpanInvocation,
    outermost,
)
from openlit._semconv import (
    GEN_AI_MEMORY_QUERY_TEXT,
    GEN_AI_MEMORY_RECORD_COUNT,
    GEN_AI_MEMORY_RECORDS,
)

# In the conventions, but not in opentelemetry-semantic-conventions yet.
SEARCH = "search_memory"
CREATE = "create_memory"
UPDATE = "update_memory"
UPSERT = "upsert_memory"
DELETE = "delete_memory"

_METRIC_ATTRIBUTES = (
    GenAI.GEN_AI_OPERATION_NAME,
    GenAI.GEN_AI_PROVIDER_NAME,
    SERVER_ADDRESS,
    SERVER_PORT,
)


def start_memory(
    operation: str | Callable[[Call], str],
    describe: Callable[[Call], Mapping[str, Any]],
) -> Callable[[Call], SpanInvocation]:
    """Build the ``start`` of a memory patch.

    ``describe`` returns the attributes specific to a call; None is dropped.
    """

    def start(call: Call) -> SpanInvocation:
        name = operation if isinstance(operation, str) else operation(call)
        query = text(call.params.get("query")) if call.capture_content else None
        return call.span(
            name,
            attributes={
                GenAI.GEN_AI_OPERATION_NAME: name,
                GEN_AI_MEMORY_QUERY_TEXT: query,
                **describe(call),
            },
            histogram=call.integration.histogram(
                GEN_AI_CLIENT_OPERATION_DURATION,
                "Duration of GenAI client operation.",
                DURATION_BUCKETS,
            ),
            metric_attributes=_METRIC_ATTRIBUTES,
        )

    return outermost(start)


def set_records(
    invocation: SpanInvocation, records: Iterable[Mapping[str, Any]], call: Call
) -> None:
    """Record the memories a call stored or found.

    Each has ``content`` and, when known, ``id``, ``score`` and ``metadata``.
    """
    records = list(records)
    invocation.set(GEN_AI_MEMORY_RECORD_COUNT, len(records))
    if call.capture_content and records:
        invocation.set(
            GEN_AI_MEMORY_RECORDS,
            [
                {
                    key: object_to_any_value(value)
                    for key, value in record.items()
                    if value is not None
                }
                for record in records
            ],
        )
