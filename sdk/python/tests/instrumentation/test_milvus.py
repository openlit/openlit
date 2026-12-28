"""Milvus, running in process with Milvus Lite."""

import pytest

from openlit.instrumentation.milvus import MilvusInstrumentor

pymilvus = pytest.importorskip("pymilvus")
pytest.importorskip("milvus_lite")

ROWS = [{"id": 1, "vector": [1.0, 0.0]}, {"id": 2, "vector": [0.0, 1.0]}]


@pytest.fixture(name="client")
def _client(telemetry, tmp_path):
    telemetry.instrument(MilvusInstrumentor, capture_parameters=True)
    client = pymilvus.MilvusClient(str(tmp_path / "demo.db"))
    client.create_collection("demo", dimension=2)
    yield client
    client.close()


def test_operations(client, telemetry):
    """Batch sizes, returned rows and parameters."""
    client.insert("demo", ROWS)
    client.upsert("demo", ROWS[0])
    client.search("demo", [[1.0, 0.0], [0.0, 1.0]], limit=2, consistency_level="Strong")
    client.query("demo", filter="id > 0", consistency_level="Strong")
    client.get("demo", 1, consistency_level="Strong")
    client.delete("demo", ids=[1, 2])
    create, insert, upsert, search, query, get, delete = telemetry.spans()
    assert create.name == "create_collection demo"
    assert insert.attributes["db.operation.batch.size"] == 2
    assert "db.operation.batch.size" not in upsert.attributes
    assert search.name == "search demo"
    assert search.attributes["db.response.returned_rows"] == 4
    assert query.attributes["db.response.returned_rows"] == 2
    assert query.attributes["db.query.parameter.filter"] == "id > 0"
    assert get.attributes["db.response.returned_rows"] == 1
    assert delete.attributes["db.operation.batch.size"] == 2


def test_a_request_object_names_the_collection(client, telemetry):
    """search() also takes one object holding every argument."""
    client.insert("demo", ROWS)
    request = pymilvus.SearchRequest("demo", data=[[1.0, 0.0]], limit=1)
    client.search(request)
    assert telemetry.spans()[-1].name == "search demo"


def test_error(client, telemetry):
    """A failed call is recorded and still raises."""
    with pytest.raises(pymilvus.MilvusException):
        client.query("missing", filter="id > 0")
    span = telemetry.spans()[-1]
    assert span.name == "query missing"
    assert not span.status.is_ok


async def test_async(client, telemetry, tmp_path):
    """The async client is recorded the same way."""
    client.insert("demo", ROWS)
    async_client = pymilvus.AsyncMilvusClient(str(tmp_path / "demo.db"))
    await async_client.query("demo", filter="id > 0", consistency_level="Strong")
    await async_client.close()
    assert telemetry.spans()[-1].attributes["db.response.returned_rows"] == 2


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(MilvusInstrumentor)
    assert len(instance._patched) == len(instance.patches)
