"""Mem0: memories stored and searched, in process or on the Mem0 platform."""

from typing import Any

from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI

from openlit._chat import get, text
from openlit._database import server_attributes
from openlit._integration import Call, Integration, Patch, SpanInvocation
from openlit._memory import (
    CREATE,
    DELETE,
    SEARCH,
    UPDATE,
    UPSERT,
    set_records,
    start_memory,
)
from openlit._semconv import (
    GEN_AI_MEMORY_RECORD_COUNT,
    GEN_AI_MEMORY_RECORD_ID,
    GEN_AI_MEMORY_STORE_ID,
)


def _add_operation(call: Call) -> str:
    """Unless told not to infer, Mem0 decides what to add and what to update."""
    infer = call.params.get("infer", get(call.params.get("options"), "infer"))
    return CREATE if infer is False else UPSERT


def _describe_local(call: Call) -> dict[str, Any]:
    return {
        GEN_AI_MEMORY_STORE_ID: text(get(call.instance, "collection_name")),
        **_describe_records(call),
    }


def _describe_platform(call: Call) -> dict[str, Any]:
    return {
        GenAI.GEN_AI_PROVIDER_NAME: "mem0",
        GEN_AI_MEMORY_STORE_ID: text(get(call.instance, "project_id")),
        **server_attributes(get(call.instance, "host")),
        **_describe_records(call),
    }


def _describe_records(call: Call) -> dict[str, Any]:
    record_id = text(call.params.get("memory_id"))
    batch = call.params.get("memories")
    return {
        GEN_AI_MEMORY_RECORD_ID: record_id,
        GEN_AI_MEMORY_RECORD_COUNT: len(batch)
        if isinstance(batch, list)
        else (1 if record_id else None),
    }


def _finish_records(invocation: SpanInvocation, response: Any, call: Call) -> None:
    """Record the memories returned: a list, one memory, or nothing."""
    results = get(response, "results") if isinstance(response, dict) else response
    if results is None and get(response, "memory"):
        results = [response]
    # The platform can answer with a pending job, which says nothing of memories.
    if not isinstance(results, list):
        return
    records = (
        {
            "id": get(item, "id"),
            "content": get(item, "memory"),
            "score": get(item, "score"),
            "metadata": get(item, "metadata"),
        }
        for item in results
    )
    set_records(invocation, records, call)


# Public methods. The models and vector stores beneath have their own spans.
_METHODS = {
    "add": (_add_operation, _finish_records),
    "search": (SEARCH, _finish_records),
    "get": (SEARCH, _finish_records),
    "get_all": (SEARCH, _finish_records),
    "update": (UPDATE, None),
    "delete": (DELETE, None),
    "delete_all": (DELETE, None),
}
_BATCHES = {"batch_update": (UPDATE, None), "batch_delete": (DELETE, None)}


class Mem0Instrumentor(Integration):
    """Records Mem0 memory operations."""

    name = "mem0"
    requires = ("mem0ai >= 1.0.0",)
    patches = [
        Patch(
            module,
            f"{kind}{cls}.{method}",
            start_memory(operation, describe),
            finish,
        )
        for module, cls, describe, methods in (
            ("mem0.memory.main", "Memory", _describe_local, _METHODS),
            (
                "mem0.client.main",
                "MemoryClient",
                _describe_platform,
                {**_METHODS, **_BATCHES},
            ),
        )
        for kind in ("", "Async")
        for method, (operation, finish) in methods.items()
    ]
