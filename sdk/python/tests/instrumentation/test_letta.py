"""Letta, against a local server."""

from importlib import import_module

import pytest

from openlit.instrumentation.letta import LettaInstrumentor

letta_client = pytest.importorskip("letta_client")

DATE = "2026-01-01T00:00:00Z"
USAGE = {
    "message_type": "usage_statistics",
    "prompt_tokens": 10,
    "completion_tokens": 4,
    "cached_input_tokens": 6,
}
STOP = {"message_type": "stop_reason", "stop_reason": "end_turn"}


def message(kind, **fields):
    """Build one of an agent's messages."""
    return {
        "id": "message-1",
        "date": DATE,
        "message_type": f"{kind}_message",
        **fields,
    }


REPLY = {
    "messages": [
        message("reasoning", reasoning="Hmm"),
        message(
            "tool_call",
            tool_call={"name": "f", "arguments": '{"x": 1}', "tool_call_id": "c1"},
        ),
        message("tool_return", tool_return="ok", tool_call_id="c1", status="success"),
        message("assistant", content="Hello"),
    ],
    "usage": USAGE,
    "stop_reason": STOP,
}
CHUNKS = [
    message("assistant", content="Hel"),
    message("assistant", content="lo"),
    STOP,
    USAGE,
]


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(LettaInstrumentor)
    server.reply = lambda path, body: REPLY
    return letta_client.Letta(api_key="secret", base_url=server.url, max_retries=0)


def test_agent_run(client, telemetry):
    """A message to an agent is one agent run, with what came of it."""
    client.agents.messages.create("agent-1", input="Hi")
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert attributes["gen_ai.operation.name"] == "invoke_agent"
    assert attributes["gen_ai.provider.name"] == "letta"
    assert attributes["gen_ai.agent.id"] == "agent-1"
    assert attributes["gen_ai.usage.input_tokens"] == 10
    assert attributes["gen_ai.usage.output_tokens"] == 4
    assert attributes["gen_ai.usage.cache_read.input_tokens"] == 6
    assert attributes["gen_ai.response.finish_reasons"] == ("stop",)
    assert "gen_ai.conversation.id" not in attributes
    assert "Hi" in str(attributes["gen_ai.input.messages"])
    kinds = [
        part["type"]
        for item in attributes["gen_ai.output.messages"]
        for part in item["parts"]
    ]
    assert kinds == ["reasoning", "tool_call", "tool_call_response", "text"]
    assert "secret" not in str(dict(attributes))


def test_stream(client, telemetry, server):
    """A stream's pieces are joined, and it ends the run."""
    server.reply = lambda path, body: CHUNKS
    stream = client.agents.messages.stream(
        "agent-1", messages=[{"role": "user", "content": "Hi"}]
    )
    assert not telemetry.spans()
    assert len(list(stream)) == 4
    (span,) = telemetry.spans()
    (output,) = span.attributes["gen_ai.output.messages"]
    assert output["parts"] == ({"type": "text", "content": "Hello"},)
    assert span.attributes["gen_ai.usage.output_tokens"] == 4


def test_stream_closed_early(client, telemetry, server):
    """What arrived before the app stopped reading is kept."""
    server.reply = lambda path, body: CHUNKS
    stream = client.agents.messages.create("agent-1", input="Hi", streaming=True)
    next(iter(stream))
    stream.close()
    (span,) = telemetry.spans()
    assert "Hel" in str(span.attributes["gen_ai.output.messages"])


def test_failed_run_in_a_stream(client, telemetry, server):
    """Letta reports a failed run as a message, not an exception."""
    error = {
        "message_type": "error_message",
        "error_type": "llm_error",
        "message": "No model",
        "run_id": "run-1",
    }
    server.reply = lambda path, body: [error]
    list(client.agents.messages.stream("agent-1", input="Hi"))
    (span,) = telemetry.spans()
    assert not span.status.is_ok
    assert span.attributes["error.type"] == "llm_error"


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 500
    with pytest.raises(letta_client.InternalServerError):
        client.agents.messages.create("agent-1", input="Hi")
    (span,) = telemetry.spans()
    assert "InternalServerError" in span.attributes["error.type"]


@pytest.mark.parametrize(
    ("given", "conversation", "agent"),
    [("conv-1", "conv-1", None), ("agent-1", None, "agent-1"), ("default", None, None)],
)
def test_conversations(client, telemetry, server, given, conversation, agent):
    """Only a real conversation is recorded as one."""
    server.reply = lambda path, body: CHUNKS
    list(client.conversations.messages.create(given, input="Hi"))
    (span,) = telemetry.spans()
    assert span.attributes.get("gen_ai.conversation.id") == conversation
    assert span.attributes.get("gen_ai.agent.id") == agent


def test_memory(client, telemetry, server):
    """Archival and core memory are memory operations."""
    passage = {"id": "passage-1", "text": "Likes tea", "embedding": None}
    server.reply = lambda path, body: (
        {
            "count": 1,
            "results": [{"id": "p", "content": "Likes tea", "timestamp": DATE}],
        }
        if "search" in path
        else passage
    )
    client.agents.passages.search("agent-1", query="tea")
    client.archives.passages.create("archive-1", text="Likes tea")
    client.archives.passages.delete("passage-1", archive_id="archive-1")
    client.agents.blocks.update("human", agent_id="agent-1", value="Likes tea")
    search, create, delete, update = telemetry.spans()
    assert search.name == "search_memory"
    assert search.attributes["gen_ai.agent.id"] == "agent-1"
    assert search.attributes["gen_ai.memory.query.text"] == "tea"
    assert search.attributes["gen_ai.memory.records"][0]["content"] == "Likes tea"
    assert create.name == "create_memory"
    assert create.attributes["gen_ai.memory.store.id"] == "archive-1"
    assert create.attributes["gen_ai.memory.record.count"] == 1
    assert delete.name == "delete_memory"
    assert delete.attributes["gen_ai.memory.record.id"] == "passage-1"
    assert update.name == "update_memory"
    assert update.attributes["gen_ai.memory.record.id"] == "human"
    assert update.attributes["server.address"] == "127.0.0.1"


async def test_async(telemetry, server):
    """The async client sends one request and gives one span per call."""
    telemetry.instrument(LettaInstrumentor)
    client = letta_client.AsyncLetta(api_key="test", base_url=server.url)
    server.reply = lambda path, body: REPLY
    await client.agents.messages.create("agent-1", input="Hi")
    server.reply = lambda path, body: CHUNKS
    stream = await client.agents.messages.stream("agent-1", input="Hi")
    assert len([chunk async for chunk in stream]) == 4
    assert len(server.requests) == len(telemetry.spans()) == 2
    assert "Hello" in str(telemetry.spans()[1].attributes["gen_ai.output.messages"])


def test_every_target_exists(telemetry):
    """The installed version has every method that is patched."""
    for module in {patch.module for patch in LettaInstrumentor.patches}:
        import_module(module)
    instance = telemetry.instrument(LettaInstrumentor)
    assert len(instance._patched) == len(instance.patches)
