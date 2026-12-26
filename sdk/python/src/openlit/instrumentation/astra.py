"""Astra DB: collections and tables of the Data API."""

from collections.abc import Callable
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

_FOUND_ONE = rows(lambda response: int(response is not None))

# Methods of collections and tables, and how to count what they return.
_COLLECTION = {
    "insert_one": None,
    "insert_many": None,
    "find_one": _FOUND_ONE,
    "find_one_and_replace": _FOUND_ONE,
    "find_one_and_update": _FOUND_ONE,
    "find_one_and_delete": _FOUND_ONE,
    "replace_one": None,
    "update_one": None,
    "update_many": None,
    "delete_one": None,
    "delete_many": None,
    "count_documents": None,
    "estimated_document_count": None,
    "distinct": rows(len),
}
_TABLE = {
    "insert_one": None,
    "insert_many": None,
    "find_one": _FOUND_ONE,
    "update_one": None,
    "delete_one": None,
    "delete_many": None,
    "count_documents": None,
    "estimated_document_count": None,
    "distinct": rows(len),
}


def _describe_target(target: Any) -> dict[str, Any]:
    """Describe a collection or table."""
    return {
        DB.DB_COLLECTION_NAME: get(target, "name"),
        DB.DB_NAMESPACE: get(target, "database", "keyspace"),
        **server_attributes(get(target, "database", "api_endpoint")),
    }


def _describe_query(call: Call) -> dict[str, Any]:
    return {
        **_describe_target(call.instance),
        DB.DB_OPERATION_BATCH_SIZE: batch_size(
            call.params.get("documents") or call.params.get("rows")
        ),
        **query_parameters(call, ("filter", "limit")),
    }


def _describe_page(*sources: str) -> Callable[[Call], dict[str, Any]]:
    def describe(call: Call) -> dict[str, Any]:
        targets = (get(call.instance, source) for source in sources)
        return _describe_target(
            next((target for target in targets if target is not None), None)
        )

    return describe


def _describe_schema(call: Call) -> dict[str, Any]:
    database = call.instance
    return {
        DB.DB_COLLECTION_NAME: text(call.params.get("name")),
        DB.DB_NAMESPACE: call.params.get("keyspace") or get(database, "keyspace"),
        **server_attributes(get(database, "api_endpoint")),
    }


# find() only builds a cursor. The database is called when a page is read, so
# each page is one operation, however the app goes through the cursor.
_CURSORS = {
    "_CollectionFindQueryEngine": ("find", ("collection", "async_collection")),
    "_CollectionFindAndRerankQueryEngine": (
        "find_and_rerank",
        ("collection", "async_collection"),
    ),
    "_TableFindQueryEngine": ("find", ("table", "async_table")),
}


class AstraInstrumentor(Integration):
    """Records Astra DB operations."""

    name = "astra"
    requires = ("astrapy >= 2.0.0",)
    patches = [
        *(
            Patch(
                f"astrapy.data.{module}",
                f"{kind}{module.title()}.{method}",
                start_query("astra", method, _describe_query),
                finish,
            )
            for module, methods in (("collection", _COLLECTION), ("table", _TABLE))
            for kind in ("", "Async")
            for method, finish in methods.items()
        ),
        *(
            Patch(
                "astrapy.data.database",
                f"{kind}Database.{method}",
                start_query("astra", method, _describe_schema),
            )
            for kind in ("", "Async")
            for method in (
                "create_collection",
                "drop_collection",
                "create_table",
                "drop_table",
            )
        ),
        *(
            Patch(
                "astrapy.data.cursors.query_engine",
                f"{engine}.{method}",
                start_query("astra", operation, _describe_page(*sources)),
                rows(lambda page: len(page[0])),
            )
            for engine, (operation, sources) in _CURSORS.items()
            for method in ("_fetch_page", "_async_fetch_page")
        ),
    ]
