"""Chroma, running in process."""

import pytest

from openlit.instrumentation.chroma import ChromaInstrumentor

chromadb = pytest.importorskip("chromadb")

SETTINGS = {"anonymized_telemetry": False}


@pytest.fixture(name="collection")
def _collection(telemetry):
    telemetry.instrument(ChromaInstrumentor, capture_parameters=True)
    client = chromadb.EphemeralClient(settings=chromadb.Settings(**SETTINGS))
    yield client.get_or_create_collection("docs", embedding_function=None)
    client.delete_collection("docs")


def test_operations(collection, telemetry):
    """Each call is one span, with its batch size or the rows it returned."""
    vectors = [[1.0, 0.0], [0.0, 1.0]]
    collection.add(ids=["a", "b"], embeddings=vectors, documents=["one", "two"])
    collection.query(query_embeddings=vectors, n_results=2, where={"x": {"$ne": 1}})
    collection.get(["a"])
    collection.delete(ids="a")
    created, add, query, get, delete = telemetry.spans()
    assert created.name == "get_or_create_collection docs"
    assert add.name == "add docs"
    assert dict(add.attributes) == {
        "db.system.name": "chroma",
        "db.operation.name": "add",
        "db.collection.name": "docs",
        "db.namespace": "default_database",
        "db.operation.batch.size": 2,
    }
    assert query.attributes["db.response.returned_rows"] == 4
    assert query.attributes["db.query.parameter.n_results"] == "2"
    assert query.attributes["db.query.parameter.where"] == '{"x":{"$ne":1}}'
    assert get.attributes["db.response.returned_rows"] == 1
    assert "db.operation.batch.size" not in delete.attributes
    assert len(telemetry.metrics()["db.client.operation.duration"]) == 5


def test_error(collection, telemetry):
    """A failed call is recorded and still raises."""
    with pytest.raises(ValueError):
        collection.add(ids=["a"], embeddings=[[1.0]], documents=["x", "y"])
    span = telemetry.spans()[-1]
    assert not span.status.is_ok
    assert span.attributes["error.type"] == "ValueError"


async def test_async_client_against_a_server(telemetry, server):
    """The async client is recorded, with the server's address."""
    collection = {
        "id": "5f0c3f0e-3c0b-4a51-8a1c-0e8f8f1c4f3a",
        "name": "docs",
        "configuration_json": {},
        "metadata": None,
        "dimension": 2,
        "tenant": "default_tenant",
        "database": "default_database",
        "version": 0,
        "log_position": 0,
    }

    def reply(path, _body):
        if path.endswith("/collections"):
            return collection
        if path.endswith("/get"):
            return {"ids": ["a", "b"], "include": []}
        if path.endswith("/identity"):
            return {"user_id": "", "tenant": "x", "databases": ["*"]}
        return {"id": collection["id"], "name": "x", "tenant": "default_tenant"}

    server.reply = reply
    telemetry.instrument(ChromaInstrumentor)
    host, port = server.url.removeprefix("http://").split(":")
    client = await chromadb.AsyncHttpClient(
        host=host, port=int(port), settings=chromadb.Settings(**SETTINGS)
    )
    docs = await client.create_collection("docs", embedding_function=None)
    await docs.get()
    create, get = telemetry.spans()
    assert create.attributes["server.port"] == int(port)
    assert get.attributes["server.address"] == "127.0.0.1"
    assert get.attributes["db.response.returned_rows"] == 2


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(ChromaInstrumentor)
    assert len(instance._patched) == len(instance.patches)
