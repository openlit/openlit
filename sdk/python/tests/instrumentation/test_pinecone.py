"""Pinecone, against a local server."""

from importlib import import_module

import pytest

from openlit.instrumentation.pinecone import PineconeInstrumentor, _index_name

pinecone = pytest.importorskip("pinecone")

VECTORS = [("a", [1.0, 0.0]), ("b", [0.0, 1.0])]


def reply(path, _body):
    """Answer the data plane's calls."""
    if path == "/query":
        matches = [{"id": "a", "score": 1.0}, {"id": "b", "score": 0.5}]
        return {"matches": matches, "namespace": "ns"}
    if path.startswith("/vectors/upsert"):
        return {"upsertedCount": 2}
    if path.startswith("/vectors/fetch"):
        return {"vectors": {"a": {"id": "a", "values": [1.0, 0.0]}}, "namespace": "ns"}
    if path.endswith("/search"):
        return {
            "result": {"hits": [{"_id": "a", "_score": 1.0, "fields": {}}]},
            "usage": {"read_units": 1},
        }
    return {}


@pytest.fixture(name="index")
def _index(telemetry, server):
    telemetry.instrument(PineconeInstrumentor, capture_parameters=True)
    server.reply = reply
    return pinecone.Pinecone(api_key="secret").index(host=server.url)


def test_operations(index, telemetry, server):
    """Batch sizes, returned rows, namespaces and parameters."""
    index.upsert(vectors=VECTORS, namespace="ns")
    index.query(vector=[1.0, 0.0], top_k=2, namespace="ns", filter={"x": 1})
    index.fetch(ids=["a"], namespace="ns")
    index.delete(ids=["a", "b"], namespace="ns")
    upsert, query, fetch, delete = telemetry.spans()
    assert upsert.name == "upsert ns"
    assert dict(upsert.attributes) == {
        "db.system.name": "pinecone",
        "db.operation.name": "upsert",
        "db.namespace": "ns",
        "db.operation.batch.size": 2,
        "server.address": "127.0.0.1",
        "server.port": int(server.url.rpartition(":")[2]),
    }
    assert query.attributes["db.response.returned_rows"] == 2
    assert query.attributes["db.query.parameter.filter"] == '{"x":1}'
    assert fetch.attributes["db.response.returned_rows"] == 1
    assert delete.attributes["db.operation.batch.size"] == 2
    assert "secret" not in str([dict(span.attributes) for span in telemetry.spans()])


def test_methods_built_on_others_give_one_span(index, telemetry):
    """search_records() calls search(); the app made one call."""
    index.search_records(namespace="ns", query={"inputs": {"text": "x"}, "top_k": 1})
    (span,) = telemetry.spans()
    assert span.attributes["db.operation.name"] == "search_records"
    assert span.attributes["db.response.returned_rows"] == 1


def test_error(index, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(pinecone.PineconeError):
        index.query(vector=[1.0], top_k=1)
    (span,) = telemetry.spans()
    assert not span.status.is_ok


async def test_async(telemetry, server):
    """The async client is recorded the same way."""
    telemetry.instrument(PineconeInstrumentor)
    server.reply = reply
    async with (
        pinecone.AsyncPinecone(api_key="test") as client,
        await client.index(host=server.url) as index,
    ):
        await index.query(vector=[1.0, 0.0], top_k=2)
    (span,) = telemetry.spans()
    assert span.name == "query"
    assert span.attributes["db.response.returned_rows"] == 2


def test_index_name_comes_from_the_host():
    """Hosts are named after the index and the project."""
    host = "https://movie-recs-abc123.svc.aped-1.pinecone.io"
    assert _index_name(host) == "movie-recs"
    assert _index_name("http://localhost:5080") is None


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    for module in {patch.module for patch in PineconeInstrumentor.patches}:
        import_module(module)
    instance = telemetry.instrument(PineconeInstrumentor)
    assert len(instance._patched) == len(instance.patches)
