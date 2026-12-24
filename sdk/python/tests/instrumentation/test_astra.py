"""Astra DB, against a local server."""

import pytest

from openlit.instrumentation.astra import AstraInstrumentor

astrapy = pytest.importorskip("astrapy")

DOCUMENTS = [{"_id": str(number)} for number in range(3)]


def reply(_path, body):
    """Answer the Data API's commands, giving find() two pages."""
    ((command, payload),) = body.items()
    if command == "find":
        first = "pageState" not in payload.get("options", {})
        documents = DOCUMENTS[:2] if first else DOCUMENTS[2:]
        return {
            "data": {"documents": documents, "nextPageState": "p2" if first else None}
        }
    if command == "findOne":
        return {"data": {"document": DOCUMENTS[0]}}
    if command == "insertMany":
        sent = [document["_id"] for document in payload["documents"]]
        return {
            "status": {"documentResponses": [{"_id": i, "status": "OK"} for i in sent]}
        }
    if command == "deleteMany":
        return {"status": {"deletedCount": 3}}
    if command == "estimatedDocumentCount":
        return {"status": {"count": 3}}
    return {"status": {"ok": 1}}


@pytest.fixture(name="database")
def _database(telemetry, server):
    telemetry.instrument(AstraInstrumentor, capture_parameters=True)
    server.reply = reply
    client = astrapy.DataAPIClient(environment="other")
    return client.get_database(server.url, token="test", keyspace="ks")


def test_operations(database, telemetry, server):
    """Writes, reads and schema calls give one span each."""
    docs = database.create_collection("docs")
    docs.insert_many(DOCUMENTS)
    docs.find_one({"_id": "0"})
    docs.delete_many({})
    docs.estimated_document_count()
    database.drop_collection("docs")
    create, insert, find_one, delete, count, drop = telemetry.spans()
    assert create.name == "create_collection docs"
    assert count.name == "estimated_document_count docs"
    assert dict(insert.attributes) == {
        "db.system.name": "astra",
        "db.operation.name": "insert_many",
        "db.collection.name": "docs",
        "db.namespace": "ks",
        "db.operation.batch.size": 3,
        "server.address": "127.0.0.1",
        "server.port": int(server.url.rpartition(":")[2]),
    }
    assert find_one.attributes["db.response.returned_rows"] == 1
    assert find_one.attributes["db.query.parameter.filter"] == '{"_id":"0"}'
    assert delete.name == "delete_many docs"
    assert drop.name == "drop_collection docs"


def test_find_records_each_page(database, telemetry):
    """A cursor stays a cursor, and its requests are what is timed."""
    cursor = database.get_collection("docs").find({}).limit(10)
    assert not telemetry.spans()
    assert cursor.to_list() == DOCUMENTS
    first, second = telemetry.spans()
    assert first.name == second.name == "find docs"
    assert first.attributes["db.response.returned_rows"] == 2
    assert second.attributes["db.response.returned_rows"] == 1


def test_distinct_is_one_span(database, telemetry):
    """distinct() reads through a cursor, which is not recorded again."""
    assert database.get_collection("docs").distinct("_id") == ["0", "1", "2"]
    (span,) = telemetry.spans()
    assert span.name == "distinct docs"
    assert span.attributes["db.response.returned_rows"] == 3


def test_error(database, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(astrapy.exceptions.DataAPIHttpException):
        database.get_collection("docs").find_one({})
    (span,) = telemetry.spans()
    assert "DataAPIHttpException" in span.attributes["error.type"]


async def test_async(database, telemetry):
    """Async collections and cursors are recorded the same way."""
    docs = database.to_async().get_collection("docs")
    await docs.insert_many(DOCUMENTS)
    assert len([document async for document in docs.find({})]) == 3
    names = [span.name for span in telemetry.spans()]
    assert names == ["insert_many docs", "find docs", "find docs"]


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(AstraInstrumentor)
    assert len(instance._patched) == len(instance.patches)
