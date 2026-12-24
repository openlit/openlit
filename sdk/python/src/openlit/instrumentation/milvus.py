"""Milvus: collections, entities and queries."""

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

_PARAMETERS = ("filter", "limit", "output_fields")


def _hits(response: Any) -> int:
    """Count search results, which come grouped by query."""
    return sum(len(hits) for hits in response)


# Client methods: the argument holding a batch, and how to count what returns.
_METHODS = {
    "create_collection": (None, None),
    "drop_collection": (None, None),
    "insert": ("data", None),
    "upsert": ("data", None),
    "delete": ("ids", None),
    "get": (None, len),
    "query": (None, len),
    "search": (None, _hits),
    "hybrid_search": (None, _hits),
    "execute_dql": ("reqs", None),
}


def _describe(batch: str | None):
    def describe(call: Call) -> dict[str, Any]:
        params = call.params
        collection = params.get("collection_name")
        # search() also takes one request object holding every argument.
        request = params.get("request") or collection
        config = get(call.instance, "_config")
        items = params.get(batch)
        return {
            DB.DB_COLLECTION_NAME: text(collection)
            or text(get(request, "collection_name")),
            DB.DB_NAMESPACE: get(config, "db_name") or None,
            # A single entity can be passed as a plain dict.
            DB.DB_OPERATION_BATCH_SIZE: None
            if isinstance(items, dict)
            else batch_size(items),
            **server_attributes(get(config, "uri")),
            **query_parameters(call, _PARAMETERS),
        }

    return describe


class MilvusInstrumentor(Integration):
    """Records Milvus operations, on a server or in Milvus Lite."""

    name = "milvus"
    requires = ("pymilvus >= 2.4.0",)
    patches = [
        Patch(
            f"pymilvus.milvus_client.{module}",
            f"{cls}.{method}",
            start_query("milvus", method, _describe(batch)),
            rows(count) if count else None,
        )
        for module, cls in (
            ("milvus_client", "MilvusClient"),
            ("async_milvus_client", "AsyncMilvusClient"),
        )
        for method, (batch, count) in _METHODS.items()
    ]
