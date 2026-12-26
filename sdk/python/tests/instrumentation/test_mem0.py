"""Mem0, on an in-process Qdrant and a local server standing in for the models."""

import json
import os
import tempfile

import pytest

from openlit.instrumentation.mem0 import Mem0Instrumentor

os.environ["MEM0_TELEMETRY"] = "False"
os.environ["MEM0_DIR"] = tempfile.mkdtemp()
mem0 = pytest.importorskip("mem0")


def reply(path, body):
    """Answer as OpenAI does, extracting one memory from every conversation."""
    usage = {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}
    if path.endswith("/embeddings"):
        count = len(body["input"])
        data = [{"index": i, "embedding": [1.0, 0.0, 0.0]} for i in range(count)]
        return {"object": "list", "model": "embed", "data": data, "usage": usage}
    content = json.dumps({"memory": [{"id": "0", "text": "Likes tea"}]})
    message = {"role": "assistant", "content": content}
    choice = {"index": 0, "finish_reason": "stop", "message": message}
    return {"id": "1", "model": "chat", "choices": [choice], "usage": usage}


@pytest.fixture(name="config")
def _config(telemetry, server, tmp_path):
    telemetry.instrument(Mem0Instrumentor)
    server.reply = reply
    model = {"api_key": "test", "openai_base_url": server.url}
    return {
        "history_db_path": str(tmp_path / "history.db"),
        "llm": {"provider": "openai", "config": {"model": "chat", **model}},
        "embedder": {
            "provider": "openai",
            "config": {"model": "embed", "embedding_dims": 3, **model},
        },
        "vector_store": {
            "provider": "qdrant",
            "config": {
                "collection_name": "people",
                "path": str(tmp_path / "qdrant"),
                "embedding_model_dims": 3,
            },
        },
    }


def test_operations(config, telemetry):
    """Each public method is one memory operation."""
    memory = mem0.Memory.from_config(config)
    (added,) = memory.add("I like tea", user_id="u")["results"]
    memory.search("What do I drink?", filters={"user_id": "u"})
    memory.get(added["id"])
    memory.get_all(filters={"user_id": "u"})
    memory.update(added["id"], "Likes coffee")
    memory.delete(added["id"])
    memory.delete_all(user_id="u")
    spans = telemetry.spans()
    assert [span.name for span in spans] == [
        "upsert_memory",
        "search_memory",
        "search_memory",
        "search_memory",
        "update_memory",
        "delete_memory",
        "delete_memory",
    ]
    add, search, get, *_, delete, delete_all = spans
    assert add.attributes["gen_ai.memory.store.id"] == "people"
    assert add.attributes["gen_ai.provider.name"] == "mem0"
    assert add.attributes["gen_ai.memory.record.count"] == 1
    assert add.attributes["gen_ai.memory.records"][0]["content"] == "Likes tea"
    assert search.attributes["gen_ai.memory.query.text"] == "What do I drink?"
    assert search.attributes["gen_ai.memory.records"][0]["score"] > 0
    assert get.attributes["gen_ai.memory.record.id"] == added["id"]
    assert delete.attributes["gen_ai.memory.record.count"] == 1
    assert "gen_ai.memory.record.id" not in delete_all.attributes
    points = telemetry.metrics()["gen_ai.client.operation.duration"]
    assert sum(point.count for point in points) == 7


def test_storing_as_given_creates(config, telemetry):
    """Without inference nothing existing is changed."""
    memory = mem0.Memory.from_config(config)
    memory.add("I like tea", user_id="u", infer=False)
    assert telemetry.spans()[0].name == "create_memory"


def test_content_can_be_left_out(config, telemetry):
    """Neither the query nor the memories are recorded when capture is off."""
    from opentelemetry.util.genai.types import ContentCapturingMode

    Mem0Instrumentor().uninstrument()
    telemetry.instrument(
        Mem0Instrumentor, content_capturing_mode=ContentCapturingMode.NO_CONTENT
    )
    memory = mem0.Memory.from_config(config)
    memory.add("I like tea", user_id="u")
    memory.search("tea", filters={"user_id": "u"})
    assert "tea" not in str([dict(span.attributes) for span in telemetry.spans()])
    assert telemetry.spans()[1].attributes["gen_ai.memory.record.count"] == 1


def test_everything_beneath_nests_once(config, telemetry):
    """Model and database calls sit under the memory span, on any thread."""
    from opentelemetry.instrumentation.genai.openai import OpenAIInstrumentor
    from opentelemetry.instrumentation.threading import ThreadingInstrumentor

    from openlit.instrumentation.qdrant import QdrantInstrumentor

    memory = mem0.Memory.from_config(config)
    for instrumentor in (ThreadingInstrumentor, OpenAIInstrumentor, QdrantInstrumentor):
        telemetry.instrument(instrumentor)
    memory.add("I like tea", user_id="u")
    *children, root = telemetry.spans()
    assert root.name == "upsert_memory"
    assert root.parent is None
    assert {span.parent.span_id for span in children} == {root.context.span_id}
    operations = [
        span.attributes.get("gen_ai.operation.name")
        or span.attributes["db.operation.name"]
        for span in children
    ]
    assert operations.count("chat") == 1
    # One to look for related memories, one to store the new one.
    assert operations.count("embeddings") == 2
    assert operations.count("query_points") == 1
    assert operations.count("upsert") == 1


def test_error(config, telemetry, server):
    """A failed call is recorded and still raises."""
    memory = mem0.Memory.from_config(config)
    server.reply = lambda path, body: 400
    with pytest.raises(Exception, match="400"):
        memory.search("tea", filters={"user_id": "u"})
    (span,) = telemetry.spans()
    assert not span.status.is_ok
    assert span.attributes["error.type"]


async def test_async(config, telemetry):
    """The async class is recorded the same way."""
    memory = mem0.AsyncMemory.from_config(config)
    await memory.add("I like tea", user_id="u")
    await memory.search("tea", filters={"user_id": "u"})
    add, search = telemetry.spans()
    assert (add.name, search.name) == ("upsert_memory", "search_memory")
    assert search.attributes["gen_ai.memory.record.count"] == 1


def test_platform(telemetry, server):
    """The hosted service is named as the provider, without its key."""

    def answer(path, _body):
        if "search" in path:
            return {"results": [{"id": "m1", "memory": "Likes tea", "score": 0.9}]}
        if "add" in path or path.startswith("/v1/memories"):
            return {"message": "Queued", "status": "PENDING", "event_id": "e"}
        return {"org_id": "o", "project_id": "p", "user_email": "test@example.com"}

    server.reply = answer
    telemetry.instrument(Mem0Instrumentor)
    client = mem0.MemoryClient(api_key="secret", host=server.url)
    client.add([{"role": "user", "content": "I like tea"}], user_id="u")
    client.search("tea", filters={"user_id": "u"})
    add, search = telemetry.spans()
    assert add.name == "upsert_memory"
    assert "gen_ai.memory.record.count" not in add.attributes
    assert search.attributes["gen_ai.provider.name"] == "mem0"
    assert search.attributes["gen_ai.memory.record.count"] == 1
    assert search.attributes["server.address"] == "127.0.0.1"
    assert "secret" not in str(dict(search.attributes))


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    instance = telemetry.instrument(Mem0Instrumentor)
    assert len(instance._patched) == len(instance.patches)
