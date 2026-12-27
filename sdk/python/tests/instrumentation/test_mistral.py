"""Mistral, against a local server."""

import json
from importlib import import_module

import pytest

from openlit.instrumentation.mistral import MistralInstrumentor

pytest.importorskip("mistralai.client")
import httpx2
from mistralai.client import Mistral
from mistralai.client.errors import SDKError

MESSAGES = [{"role": "user", "content": "Weather in Paris?"}]
USAGE = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100}
THINKING = {"type": "thinking", "thinking": [{"type": "text", "text": "Hmm"}]}


def conversation(body):
    """Answer a turn of a conversation."""
    call = {"tool_call_id": "t1", "name": "weather", "arguments": '{"city": "Paris"}'}
    if not body.get("stream"):
        said = {"type": "message.output", "content": "Sunny", "model": "real-model"}
        outputs = [said, {"type": "function.call", **call}]
        return {
            "object": "conversation.response",
            "conversation_id": "c1",
            "outputs": outputs,
            "usage": USAGE,
        }
    word = {"type": "message.output.delta", "id": "m1", "role": "assistant"}
    return [
        {"type": "conversation.response.started", "conversation_id": "c1"},
        {**word, "content": "Sun"},
        {**word, "content": "ny"},
        {"type": "function.call.delta", "id": "f1", "output_index": 1, **call},
        {"type": "conversation.response.done", "usage": USAGE},
    ]


def reply(path, body):
    """Answer like Mistral."""
    base = {"id": "r1", "object": "x", "created": 1, "model": "real-model"}
    if "conversations" in path:
        return conversation(body)
    if "embeddings" in path:
        data = [{"index": 0, "object": "embedding", "embedding": [0.1]}]
        return {**base, "data": data, "usage": {**USAGE, "completion_tokens": 0}}
    if "transcriptions" in path:
        usage = {**USAGE, "prompt_audio_seconds": 3}
        return {
            "model": "real-model",
            "text": "hello",
            "language": "en",
            "segments": [],
            "usage": usage,
        }
    if "speech" in path:
        return {"audio_data": "AA=="}
    if body.get("stream"):

        def chunk(content, finish=None, usage=None):
            choice = {"index": 0, "delta": {"content": content}}
            choice["finish_reason"] = finish
            return {**base, "choices": [choice], "usage": usage}

        return [chunk([THINKING]), chunk("Sun"), chunk("ny", "stop", USAGE)]
    message = {
        "role": "assistant",
        "content": [THINKING, {"type": "text", "text": "Sunny"}],
    }
    choice = {"index": 0, "finish_reason": "stop", "message": message}
    return {**base, "choices": [choice], "usage": USAGE}


def named_events(request):
    """Stream a conversation, whose events need a name of their own."""
    events = conversation(json.loads(request.content))
    text = "".join(
        f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
    )
    return httpx2.Response(
        200, text=text, headers={"content-type": "text/event-stream"}
    )


@pytest.fixture(name="client")
def _client(telemetry, server):
    telemetry.instrument(MistralInstrumentor)
    server.reply = reply
    return Mistral(api_key="test", server_url=server.url)


def test_every_target_exists(telemetry):
    """The installed version has each method, and its own tracing."""
    instance = telemetry.instrument(MistralInstrumentor)
    for patch in instance.patches:
        import_module(patch.module)
    import_module("mistralai.client._hooks.tracing")
    assert len(instance._patched) == len(instance.patches) + 1


@pytest.mark.parametrize("stream", [False, True])
def test_chat(client, telemetry, server, stream):
    """Reasoning and text are kept apart, streamed or not."""
    request = {"model": "priced-model", "messages": MESSAGES, "max_tokens": 9}
    if stream:
        with client.chat.stream(**request) as events:
            assert len(list(events)) == 3
    else:
        client.chat.complete(**request)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "mistral"
    assert attributes["server.port"] == int(server.url.rpartition(":")[2])
    assert attributes["gen_ai.request.max_tokens"] == 9
    assert "gen_ai.request.top_p" not in attributes
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    thought, said = attributes["gen_ai.output.messages"][0]["parts"]
    assert (thought["type"], thought["content"]) == ("reasoning", "Hmm")
    assert said["content"] == "Sunny"


def test_fim_and_agent(client, telemetry):
    """Code completion and hosted agents have operations of their own."""
    client.fim.complete(model="m", prompt="def f")
    client.agents.complete(agent_id="a1", messages=MESSAGES)
    fim, agent = telemetry.spans()
    assert fim.name == "text_completion m"
    assert fim.attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "def f"
    assert agent.attributes["gen_ai.operation.name"] == "invoke_agent"
    assert agent.attributes["gen_ai.agent.id"] == "a1"
    assert agent.attributes["gen_ai.usage.input_tokens"] == 1000


@pytest.mark.parametrize("stream", [False, True])
def test_conversation(client, telemetry, stream):
    """A turn records Mistral's own conversation id."""
    request = {
        "model": "priced-model",
        "inputs": "Weather?",
        "instructions": "Be brief",
        "completion_args": {"temperature": 0.5},
    }
    if stream:
        transport = httpx2.MockTransport(named_events)
        client = Mistral(api_key="test", client=httpx2.Client(transport=transport))
        with client.beta.conversations.start_stream(**request) as events:
            assert len(list(events)) == 5
    else:
        client.beta.conversations.start(**request)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.conversation.id"] == "c1"
    assert attributes["gen_ai.request.temperature"] == 0.5
    assert attributes["gen_ai.system_instructions"][0]["content"] == "Be brief"
    assert attributes["gen_ai.input.messages"][0]["parts"][0]["content"] == "Weather?"
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.response.finish_reasons"] == ("tool_call",)
    said, tool = attributes["gen_ai.output.messages"][0]["parts"]
    assert said["content"] == "Sunny"
    assert (tool["name"], tool["arguments"]) == ("weather", {"city": "Paris"})


def test_conversation_with_agent(client, telemetry):
    """Tool results go in, and an agent's turn is an agent span."""
    client.beta.conversations.start(agent_id="a1", inputs="Hi")
    client.beta.conversations.append(
        conversation_id="c1",
        inputs=[{"type": "function.result", "tool_call_id": "t1", "result": "21C"}],
    )
    started, appended = telemetry.spans()
    assert started.attributes["gen_ai.agent.id"] == "a1"
    assert appended.attributes["gen_ai.conversation.id"] == "c1"
    (message,) = appended.attributes["gen_ai.input.messages"]
    assert (message["role"], message["parts"][0]["response"]) == ("tool", "21C")


def test_embeddings_and_audio(client, telemetry):
    """Transcripts are priced by their length."""
    client.embeddings.create(model="priced-embedding", inputs=["a"])
    client.audio.transcriptions.complete(
        model="priced-audio", file={"file_name": "a.wav", "content": b"x"}
    )
    client.audio.speech.complete(model="priced-audio", input="a" * 1000)
    embedding, transcript, speech = telemetry.spans()
    assert embedding.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)
    assert transcript.attributes["gen_ai.usage.cost"] == pytest.approx(3.0)
    assert speech.attributes["gen_ai.usage.cost"] == pytest.approx(1.0)


def test_own_tracing_adds_no_second_span(telemetry, server, monkeypatch):
    """Turning on the library's tracing does not record a call twice."""
    monkeypatch.setenv("MISTRAL_SDK_TELEMETRY", "global")
    monkeypatch.setattr(
        "opentelemetry.trace.get_tracer_provider", lambda: telemetry.tracer_provider
    )
    telemetry.instrument(MistralInstrumentor)
    server.reply = reply
    client = Mistral(api_key="test", server_url=server.url)
    client.chat.complete(model="m", messages=MESSAGES)
    assert [span.name for span in telemetry.spans()] == ["chat m"]


def test_error(client, telemetry, server):
    """A failed call is recorded and still raises."""
    server.reply = lambda path, body: 400
    with pytest.raises(SDKError):
        client.chat.complete(model="m", messages=MESSAGES)
    (span,) = telemetry.spans()
    assert "SDKError" in span.attributes["error.type"]


async def test_async(client, telemetry):
    """Async calls and streams are recorded the same way."""
    await client.chat.complete_async(model="m", messages=MESSAGES)
    stream = await client.chat.stream_async(model="m", messages=MESSAGES)
    assert len([event async for event in stream]) == 3
    await client.beta.conversations.start_async(model="m", inputs="Hi")
    assert [span.name for span in telemetry.spans()] == ["chat m"] * 3
