"""Qdrant, running in process."""

import pytest

from openlit.instrumentation.qdrant import QdrantInstrumentor

qdrant_client = pytest.importorskip("qdrant_client")
models = pytest.importorskip("qdrant_client.models")

VECTORS = models.VectorParams(size=2, distance=models.Distance.COSINE)
POINTS = [
    models.PointStruct(id=1, vector=[1.0, 0.0], payload={"kind": "a"}),
    models.PointStruct(id=2, vector=[0.0, 1.0], payload={"kind": "b"}),
]


def test_operations(telemetry):
    """Batch sizes and returned rows, whether arguments are named or not."""
    telemetry.instrument(QdrantInstrumentor)
    client = qdrant_client.QdrantClient(":memory:")
    client.create_collection("demo", vectors_config=VECTORS)
    client.upsert("demo", POINTS)
    client.upload_points("demo", iter(POINTS))
    client.query_points(collection_name="demo", query=[1.0, 0.0], limit=1)
    client.query_batch_points("demo", [models.QueryRequest(query=[1.0, 0.0])] * 2)
    client.query_points_groups("demo", group_by="kind", query=[1.0, 0.0])
    client.retrieve("demo", [1])
    client.scroll("demo")
    client.set_payload("demo", {"seen": True}, points=[1])
    client.delete("demo", [1, 2])
    found = {span.attributes["db.operation.name"]: span for span in telemetry.spans()}
    assert len(found) == len(telemetry.spans()) == 10
    assert {span.attributes["db.collection.name"] for span in found.values()} == {
        "demo"
    }
    assert found["upsert"].name == "upsert demo"
    batches = {
        name: span.attributes["db.operation.batch.size"]
        for name, span in found.items()
        if "db.operation.batch.size" in span.attributes
    }
    assert batches == {"upsert": 2, "query_batch_points": 2, "delete": 2}
    rows = {
        name: span.attributes["db.response.returned_rows"]
        for name, span in found.items()
        if "db.response.returned_rows" in span.attributes
    }
    assert rows == {
        "query_points": 1,
        "query_batch_points": 4,
        "query_points_groups": 2,
        "retrieve": 1,
        "scroll": 2,
    }


def test_iterators_are_left_for_the_client(telemetry):
    """Recording an upload does not use up the points."""
    telemetry.instrument(QdrantInstrumentor)
    client = qdrant_client.QdrantClient(":memory:")
    client.create_collection("demo", vectors_config=VECTORS)
    client.upload_points("demo", iter(POINTS))
    assert client.count("demo").count == 2


@pytest.mark.parametrize("captured", [True, False])
def test_parameters_are_opt_in(telemetry, captured):
    """Filters can hold user data, so they are recorded only when asked for."""
    telemetry.instrument(QdrantInstrumentor, capture_parameters=captured)
    client = qdrant_client.QdrantClient(":memory:")
    client.create_collection("demo", vectors_config=VECTORS)
    client.query_points("demo", query=[1.0, 0.0], query_filter=models.Filter(must=[]))
    recorded = "db.query.parameter.query_filter" in telemetry.spans()[-1].attributes
    assert recorded is captured


def test_remote_server_and_error(telemetry, server):
    """A failed request is recorded with the server's address."""
    server.reply = lambda path, body: 500
    telemetry.instrument(QdrantInstrumentor)
    client = qdrant_client.QdrantClient(url=server.url, check_compatibility=False)
    with pytest.raises(Exception, match="500"):
        client.scroll("demo")
    (span,) = telemetry.spans()
    assert span.attributes["server.address"] == "127.0.0.1"
    assert span.attributes["server.port"] == int(server.url.rpartition(":")[2])
    assert "UnexpectedResponse" in span.attributes["error.type"]
    (point,) = telemetry.metrics()["db.client.operation.duration"]
    assert point.attributes["error.type"] == span.attributes["error.type"]


async def test_async(telemetry):
    """The async client is recorded the same way."""
    telemetry.instrument(QdrantInstrumentor)
    client = qdrant_client.AsyncQdrantClient(":memory:")
    await client.create_collection("demo", vectors_config=VECTORS)
    await client.upsert("demo", POINTS)
    await client.query_points("demo", query=[1.0, 0.0])
    query = telemetry.spans()[-1]
    assert query.name == "query_points demo"
    assert query.attributes["db.response.returned_rows"] == 2


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(QdrantInstrumentor)
    assert len(instance._patched) == len(instance.patches)
