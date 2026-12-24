"""Chroma: collections and the queries run on them."""

from typing import Any

from opentelemetry.semconv._incubating.attributes import db_attributes as DB

from openlit._chat import get, text
from openlit._database import (
    batch_size,
    query_parameters,
    rows,
    server_attributes,
    start_query,
)
from openlit._integration import Call, Integration, Patch

_PARAMETERS = ("query_texts", "where", "where_document", "n_results", "limit")


def _count(response: Any) -> int:
    """Count records, grouped by query when the call held several."""
    ids = get(response, "ids") or []
    return sum(len(group) if isinstance(group, list) else 1 for group in ids)


# Collection methods: the argument holding a batch, and whether rows come back.
_METHODS = {
    "add": ("ids", None),
    "update": ("ids", None),
    "upsert": ("ids", None),
    "delete": ("ids", None),
    "count": (None, None),
    "get": (None, rows(_count)),
    "peek": (None, rows(_count)),
    "query": ("query_texts", rows(_count)),
    "search": ("searches", rows(_count)),
}


def _describe_query(batch: str | None):
    def describe(call: Call) -> dict[str, Any]:
        collection = call.instance
        return {
            DB.DB_COLLECTION_NAME: get(collection, "name"),
            DB.DB_NAMESPACE: get(collection, "database"),
            DB.DB_OPERATION_BATCH_SIZE: batch_size(call.params.get(batch)),
            **server_attributes(get(collection, "_client", "_api_url")),
            **query_parameters(call, _PARAMETERS),
        }

    return describe


def _describe_collection(call: Call) -> dict[str, Any]:
    return {
        DB.DB_COLLECTION_NAME: text(call.params.get("name")),
        DB.DB_NAMESPACE: get(call.instance, "database"),
        **server_attributes(get(call.instance, "_server", "_api_url")),
    }


class ChromaInstrumentor(Integration):
    """Records Chroma operations, in process or against a server.

    Chroma's own tracing is off by default and replaces the app's global tracer
    provider when turned on, so it is left alone.
    """

    name = "chroma"
    requires = ("chromadb >= 0.6.0",)
    patches = [
        *(
            Patch(
                f"chromadb.api.models.{kind}Collection",
                f"{kind}Collection.{method}",
                start_query("chroma", method, _describe_query(batch)),
                finish,
            )
            for kind in ("", "Async")
            for method, (batch, finish) in _METHODS.items()
        ),
        *(
            Patch(
                f"chromadb.api.{module}",
                f"{cls}.{method}",
                start_query("chroma", method, _describe_collection),
            )
            for module, cls in (("client", "Client"), ("async_client", "AsyncClient"))
            for method in (
                "create_collection",
                "get_or_create_collection",
                "delete_collection",
            )
        ),
    ]
