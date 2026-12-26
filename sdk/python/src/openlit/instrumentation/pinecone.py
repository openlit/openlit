"""Pinecone: indexes, and the vectors, records and documents in them."""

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

_PARAMETERS = ("filter", "top_k", "inputs")

_MATCHES = rows(lambda response: len(response.matches))
_VECTORS = rows(lambda response: len(response.vectors))
_HITS = rows(lambda response: len(response.result.hits))

# Methods: the argument holding a batch, and how to count what they return.
_INDEX = {
    "upsert": ("vectors", None),
    "upsert_records": ("records", None),
    "upsert_from_dataframe": ("df", None),
    "query": (None, _MATCHES),
    "query_namespaces": ("namespaces", _MATCHES),
    "fetch": (None, _VECTORS),
    "fetch_by_metadata": (None, _VECTORS),
    "search": (None, _HITS),
    "search_records": (None, _HITS),
    "update": (None, None),
    "delete": ("ids", None),
}
_DOCUMENTS = {
    "upsert": ("documents", None),
    "batch_upsert": ("documents", None),
    "search": (None, _MATCHES),
    "fetch": (None, rows(lambda response: len(response.documents))),
    "update": ("documents", None),
    "delete": ("ids", None),
}
_DATA = (
    ("pinecone.index", "Index", _INDEX),
    ("pinecone.async_client.async_index", "AsyncIndex", _INDEX),
    ("pinecone.grpc", "GrpcIndex", _INDEX),
    ("pinecone.client.documents", "Documents", _DOCUMENTS),
    ("pinecone.async_client.documents", "AsyncDocuments", _DOCUMENTS),
)
_CONTROL = (
    ("pinecone.client.indexes", "Indexes"),
    ("pinecone.async_client.indexes", "AsyncIndexes"),
)


def _index_name(host: Any) -> str | None:
    """Read an index's name from its host, "<name>-<project>.svc.<region>...".

    The data client knows nothing else about the index it talks to.
    """
    label, separator, _ = str(host).partition("://")[2].partition(".svc.")
    return label.rpartition("-")[0] or None if separator else None


def _describe_data(batch: str | None):
    def describe(call: Call) -> dict[str, Any]:
        host = get(call.instance, "_host") or ""
        url = host if "://" in host else f"https://{host}"
        return {
            DB.DB_COLLECTION_NAME: _index_name(url),
            DB.DB_NAMESPACE: text(call.params.get("namespace")) or None,
            DB.DB_OPERATION_BATCH_SIZE: batch_size(call.params.get(batch)),
            **server_attributes(url),
            **query_parameters(call, _PARAMETERS),
        }

    return describe


def _describe_control(call: Call) -> dict[str, Any]:
    return {DB.DB_COLLECTION_NAME: text(call.params.get("name"))}


class PineconeInstrumentor(Integration):
    """Records Pinecone operations."""

    name = "pinecone"
    requires = ("pinecone >= 10.0.0",)
    lazy = True
    patches = [
        *(
            Patch(
                module,
                f"{cls}.{method}",
                start_query("pinecone", method, _describe_data(batch)),
                finish,
            )
            for module, cls, methods in _DATA
            for method, (batch, finish) in methods.items()
        ),
        *(
            Patch(
                module,
                f"{cls}.{method}",
                start_query("pinecone", operation, _describe_control),
            )
            for module, cls in _CONTROL
            for method, operation in (
                ("create", "create_index"),
                ("create_for_model", "create_index_for_model"),
                ("delete", "delete_index"),
            )
        ),
    ]
