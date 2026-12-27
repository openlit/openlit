"""Qdrant: collections, points and queries."""

from typing import Any

from opentelemetry.semconv._incubating.attributes import db_attributes as DB
from opentelemetry.semconv.attributes.server_attributes import (
    SERVER_ADDRESS,
    SERVER_PORT,
)

from openlit._chat import get
from openlit._database import batch_size, query_parameters, rows, start_query
from openlit._integration import Call, Integration, Patch

_PARAMETERS = ("query_filter", "scroll_filter", "count_filter", "facet_filter", "limit")


def _points(response: Any) -> int:
    return len(get(response, "points") or ())


# Client methods: the argument holding a batch, and how to count what returns.
_METHODS = {
    "create_collection": (None, None),
    "delete_collection": (None, None),
    "upsert": ("points", None),
    "upload_points": ("points", None),
    "upload_collection": ("vectors", None),
    "update_vectors": ("points", None),
    "delete_vectors": ("points", None),
    "delete": ("points_selector", None),
    "set_payload": (None, None),
    "batch_update_points": ("update_operations", None),
    "count": (None, None),
    "retrieve": (None, len),
    "scroll": (None, lambda response: len(response[0])),
    "facet": (None, lambda response: len(get(response, "hits") or ())),
    "query_points": (None, _points),
    "query_batch_points": (
        "requests",
        lambda response: sum(_points(item) for item in response),
    ),
    "query_points_groups": (
        None,
        lambda response: sum(len(group.hits) for group in response.groups),
    ),
}


def _describe(batch: str | None):
    def describe(call: Call) -> dict[str, Any]:
        remote = get(call.instance, "_client")
        return {
            DB.DB_COLLECTION_NAME: call.params.get("collection_name"),
            DB.DB_OPERATION_BATCH_SIZE: batch_size(call.params.get(batch)),
            SERVER_ADDRESS: get(remote, "_host"),
            SERVER_PORT: get(remote, "_port"),
            **query_parameters(call, _PARAMETERS),
        }

    return describe


class QdrantInstrumentor(Integration):
    """Records Qdrant operations, in process or against a server."""

    name = "qdrant"
    requires = ("qdrant-client >= 1.10.0",)
    patches = [
        Patch(
            f"qdrant_client.{module}",
            f"{cls}.{method}",
            start_query("qdrant", method, _describe(batch)),
            rows(count) if count else None,
        )
        for module, cls in (
            ("qdrant_client", "QdrantClient"),
            ("async_qdrant_client", "AsyncQdrantClient"),
        )
        for method, (batch, count) in _METHODS.items()
    ]
