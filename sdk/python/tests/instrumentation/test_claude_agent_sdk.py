"""The Claude Agent SDK, over a transport that plays back a conversation."""

import asyncio
import json
from collections import Counter

import pytest

sdk = pytest.importorskip("claude_agent_sdk", minversion="0.2")

from openlit.instrumentation.claude_agent_sdk import (
    ClaudeAgentSDKInstrumentor,
)

AGENT = "invoke_agent claude-agent-sdk"
CHAT = "chat claude-sonnet-5"
USAGE = {
    "input_tokens": 10,
    "cache_read_input_tokens": 900,
    "cache_creation_input_tokens": 90,
    "output_tokens": 100,
}
INIT = {"type": "system", "subtype": "init", "session_id": "s1"}


class Playback(sdk.Transport):
    """Answers each prompt with the next list of messages."""

    def __init__(self, *turns, error=None):
        self._turns = list(turns)
        self._error = error
        self._queue = asyncio.Queue()

    async def connect(self):
        """Nothing to start."""

    async def write(self, data):
        """Answer a control request, or play the next turn."""
        message = json.loads(data)
        if message["type"] == "control_request":
            response = {"subtype": "success", "request_id": message["request_id"]}
            response["response"] = {}
            await self._queue.put({"type": "control_response", "response": response})
        elif message["type"] == "user":
            for item in self._turns.pop(0):
                await self._queue.put(item)

    async def read_messages(self):
        """Yield what was queued."""
        while (message := await self._queue.get()) is not None:
            yield message
        if self._error:
            raise self._error

    async def close(self):
        """End the stream."""
        await self._queue.put(None)

    async def end_input(self):
        """End the stream once the prompt has been answered."""
        await self._queue.put(None)

    def is_ready(self):
        """Always."""
        return True


def says(message_id, *blocks, parent=None, **extra):
    """Build a response."""
    message = {"id": message_id, "model": "claude-sonnet-5", "content": list(blocks)}
    # Claude Code repeats a placeholder here, which must not be counted.
    message["usage"] = {**USAGE, "output_tokens": 1}
    return {
        "type": "assistant",
        "message": message,
        "parent_tool_use_id": parent,
        **extra,
    }


def text(value):
    """Build a block of text."""
    return {"type": "text", "text": value}


def uses(tool_id, name, **arguments):
    """Build a tool call."""
    return {"type": "tool_use", "id": tool_id, "name": name, "input": arguments}


def returns(tool_id, content, parent=None, is_error=False, **extra):
    """Build a tool result."""
    block = {"type": "tool_result", "tool_use_id": tool_id, "content": content}
    message = {"role": "user", "content": [{**block, "is_error": is_error}]}
    return {"type": "user", "message": message, "parent_tool_use_id": parent, **extra}


def result(cost, **extra):
    """Build the end of a turn."""
    return {
        "type": "result",
        "subtype": "success",
        "duration_ms": 1,
        "duration_api_ms": 1,
        "is_error": False,
        "num_turns": 1,
        "session_id": "s1",
        "total_cost_usd": cost,
        "usage": USAGE,
        "result": "It is sunny",
        **extra,
    }


WEATHER = "mcp__sky__weather"
TURN = [
    INIT,
    says("m1", text("Let me look")),
    says("m1", uses("t1", WEATHER, city="Paris")),
    returns("t1", "Sunny"),
    says("m2", text("It is sunny")),
    result(0.5),
]
TOOL = f"execute_tool {WEATHER}"
ONE_TURN = {(AGENT, None): 1, (CHAT, AGENT): 2, (TOOL, AGENT): 1}


@pytest.fixture(name="instrumentor", autouse=True)
def _instrumentor(telemetry):
    return telemetry.instrument(ClaudeAgentSDKInstrumentor)


def options(**extra):
    """Build options with a model and instructions."""
    return sdk.ClaudeAgentOptions(
        model="claude-sonnet-5", system_prompt="You read the sky", **extra
    )


async def ask(turn, transport=None, **extra):
    """Run one query to its end."""
    stream = sdk.query(
        prompt="Weather in Paris?",
        options=options(**extra),
        transport=transport or Playback(turn),
    )
    return [message async for message in stream]


def tree(spans):
    """Count pairs of a span's name and its parent's."""
    by_id = {span.context.span_id: span.name for span in spans}
    return Counter(
        (span.name, by_id.get(span.parent.span_id) if span.parent else None)
        for span in spans
    )


def runs(telemetry):
    """Return the attributes of each main agent run."""
    return [span.attributes for span in telemetry.spans() if span.name == AGENT]


def test_every_target_exists(instrumentor):
    """This version of the SDK has every method we patch."""
    assert len(instrumentor._patched) == 5


async def test_query(telemetry):
    """The agent, its tool and each response are recorded once."""
    assert len(await ask(TURN)) == len(TURN)
    spans = telemetry.spans()
    assert tree(spans) == ONE_TURN
    assert len({span.context.trace_id for span in spans}) == 1
    assert {span.attributes["gen_ai.conversation.id"] for span in spans} == {"s1"}

    (run,) = runs(telemetry)
    assert run["gen_ai.usage.input_tokens"] == 1000
    assert run["gen_ai.usage.cache_read.input_tokens"] == 900
    assert run["gen_ai.usage.output_tokens"] == 100
    assert run["gen_ai.usage.cost"] == 0.5
    assert run["gen_ai.system_instructions"][0]["content"] == "You read the sky"
    assert run["gen_ai.output.messages"][0]["parts"][0]["content"] == "It is sunny"

    first, second = (span for span in spans if span.name == CHAT)
    # Tokens and cost would otherwise be counted twice.
    assert not any("usage" in key for key in first.attributes)
    parts = first.attributes["gen_ai.output.messages"][0]["parts"]
    assert [part["type"] for part in parts] == ["text", "tool_call"]
    parts = second.attributes["gen_ai.input.messages"][0]["parts"]
    assert parts[0]["response"] == "Sunny"

    (tool,) = (span for span in spans if span.name == TOOL)
    assert tool.attributes["gen_ai.tool.call.id"] == "t1"
    assert tool.attributes["gen_ai.tool.call.arguments"] == {"city": "Paris"}
    assert tool.attributes["gen_ai.tool.call.result"] == {"value": "Sunny"}
    assert first.end_time <= tool.start_time < tool.end_time <= second.start_time


async def test_parallel_tools(telemetry):
    """Calls of one response arrive as messages of their own."""
    await ask(
        [
            says("m1", uses("t1", "Read")),
            returns("t1", "one"),
            says("m1", uses("t2", "Read")),
            returns("t2", "two", is_error=True),
            says("m2", text("Done")),
            result(0.5),
        ]
    )
    spans = telemetry.spans()
    tool = "execute_tool Read"
    assert tree(spans) == {(AGENT, None): 1, (CHAT, AGENT): 2, (tool, AGENT): 2}
    errors = [span.attributes.get("error.type") for span in spans if span.name == tool]
    assert errors == [None, "_OTHER"]


@pytest.mark.parametrize("background", [False, True])
async def test_subagent(telemetry, background):
    """A sub-agent sits under the tool call that started it."""
    state = {"tool_use_result": {"status": "async_launched"}} if background else {}
    start = returns("t1", "It is sunny", **state)
    work = [
        says("m2", uses("t2", "Read"), parent="t1"),
        returns("t2", "a file", parent="t1"),
        says("m3", text("Sunny"), parent="t1"),
    ]
    done = {
        "type": "system",
        "subtype": "task_notification",
        "task_id": "x",
        "status": "completed",
        "output_file": "",
        "summary": "It is sunny",
        "uuid": "u",
        "session_id": "s1",
        "tool_use_id": "t1",
    }
    asked = {"subagent_type": "reader", "prompt": "Read it"}
    definition = sdk.AgentDefinition(description="Reads", prompt="You read")
    await ask(
        [
            says("m1", uses("t1", "Agent", **asked)),
            *([start, *work, done] if background else [*work, start]),
            says("m4", text("Done")),
            result(0.5),
        ],
        agents={"reader": definition},
    )
    spans = telemetry.spans()
    reader = "invoke_agent reader"
    assert tree(spans) == {
        (AGENT, None): 1,
        (CHAT, AGENT): 2,
        ("execute_tool Agent", AGENT): 1,
        (reader, "execute_tool Agent"): 1,
        (CHAT, reader): 2,
        ("execute_tool Read", reader): 1,
    }
    (span,) = (span for span in spans if span.name == reader)
    assert span.attributes["gen_ai.agent.description"] == "Reads"
    parts = span.attributes["gen_ai.output.messages"][0]["parts"]
    assert parts[0]["content"] == "It is sunny"


async def test_client(telemetry):
    """Each turn is a run with its own share of the running total."""
    after_reset = {
        "type": "conversation_reset",
        "new_conversation_id": "c",
        "uuid": "u",
        "session_id": "s1",
    }
    transport = Playback(
        TURN,
        [*TURN[1:-1], result(0.75)],
        [after_reset, says("m3", text("Hi")), result(0.1)],
    )
    async with sdk.ClaudeSDKClient(options(), transport) as client:
        for _ in range(3):
            await client.query("Weather in Paris?")
            messages = [message async for message in client.receive_response()]
            assert isinstance(messages[-1], sdk.ResultMessage)
    first, second, third = runs(telemetry)
    assert first["gen_ai.usage.cost"] == 0.5
    assert second["gen_ai.usage.cost"] == 0.25
    assert third["gen_ai.usage.cost"] == 0.1
    assert second["gen_ai.usage.input_tokens"] == 1000
    assert second["gen_ai.input.messages"][0]["parts"][0]["content"].startswith("Wea")
    assert len(telemetry.spans()) == 4 + 4 + 2


async def test_client_receive_messages(telemetry):
    """Reading the raw messages gives the same trace."""
    async with sdk.ClaudeSDKClient(options(), Playback(TURN)) as client:
        await client.query("Weather in Paris?")
        async for message in client.receive_messages():
            if isinstance(message, sdk.ResultMessage):
                break
    assert tree(telemetry.spans()) == ONE_TURN


async def test_prompt_given_to_connect(telemetry):
    """A turn that ``connect`` started is recorded too."""
    client = sdk.ClaudeSDKClient(options(), Playback(TURN))
    await client.connect("Weather in Paris?")
    assert [message async for message in client.receive_response()]
    await client.disconnect()
    assert tree(telemetry.spans()) == ONE_TURN


async def test_disconnect_ends_an_open_turn(telemetry):
    """A turn the app never read to its end still shows up."""
    async with sdk.ClaudeSDKClient(options(), Playback(TURN)) as client:
        await client.query("Weather in Paris?")
    assert len(runs(telemetry)) == 1


async def test_resumed_session(telemetry):
    """What an earlier call spent is not counted again."""
    await ask(TURN)
    await ask([INIT, says("m9", text("Hi")), result(0.6)], resume="s1")
    first, second = runs(telemetry)
    assert first["gen_ai.usage.cost"] == 0.5
    assert second["gen_ai.usage.cost"] == pytest.approx(0.1)


async def test_unknown_session(telemetry):
    """When earlier spending is unknown, so is the cost."""
    await ask(TURN, resume="s0")
    (run,) = runs(telemetry)
    assert "gen_ai.usage.cost" not in run
    assert run["gen_ai.usage.input_tokens"] == 1000


async def test_failed_request(telemetry):
    """A failed API request fails the response and the agent."""
    failure = says("m1", text("API Error"), error="rate_limit")
    failure["message"]["model"] = "<synthetic>"
    await ask([failure, result(0.0, is_error=True, api_error_status=429)])
    chat, run = telemetry.spans()
    assert chat.attributes["error.type"] == "rate_limit"
    assert "gen_ai.response.model" not in chat.attributes
    assert run.attributes["error.type"] == "429"


async def test_no_response_no_span(telemetry):
    """A turn stopped at its limit made no request after the last tool."""
    await ask([*TURN[:4], result(0.5, subtype="error_max_turns", is_error=True)])
    assert tree(telemetry.spans()) == ONE_TURN | {(CHAT, AGENT): 1}
    assert runs(telemetry)[0]["error.type"] == "error_max_turns"


async def test_transport_error(telemetry):
    """The app sees a broken connection, and so does the span."""
    transport = Playback(TURN[:3], error=ConnectionError("gone"))
    with pytest.raises(Exception, match="gone"):
        await ask(None, transport)
    (run,) = runs(telemetry)
    assert run["error.type"]


@pytest.mark.parametrize("method", ["receive_response", "receive_messages"])
async def test_client_transport_error(telemetry, method):
    """A connection that breaks during a client's turn fails that turn."""
    error = sdk.ProcessError("gone", exit_code=1)
    transport = Playback(TURN, [*TURN[1:3], None], error=error)
    with pytest.raises(sdk.ProcessError):
        async with sdk.ClaudeSDKClient(options(), transport) as client:
            await client.query("Weather in Paris?")
            assert [message async for message in client.receive_response()]
            await client.query("And in Rome?")
            async for _ in getattr(client, method)():
                pass
    first, second = runs(telemetry)
    assert "error.type" not in first
    assert second["error.type"].endswith("ProcessError")
    broken = {(AGENT, None): 1, (CHAT, AGENT): 1, (TOOL, AGENT): 1}
    assert tree(telemetry.spans()) == Counter(ONE_TURN) + Counter(broken)


@pytest.mark.parametrize("is_client", [False, True])
async def test_broken_connection_fails_what_was_open(telemetry, is_client):
    """The tool, sub-agent and response it cut short did not succeed."""
    asked = {"subagent_type": "reader", "prompt": "Read it"}
    turn = [
        says("m1", uses("t1", "Read")),
        returns("t1", "a file"),
        says("m2", uses("t2", "Agent", **asked)),
        says("m3", text("Let me"), parent="t2"),
    ]
    error = sdk.ProcessError("gone", exit_code=1)
    transport = Playback([*turn, None], error=error)
    with pytest.raises(sdk.ProcessError):
        if is_client:
            async with sdk.ClaudeSDKClient(options(), transport) as client:
                await client.query("Weather in Paris?")
                async for _ in client.receive_response():
                    pass
        else:
            await ask(None, transport)
    by_id = {span.context.span_id: span.name for span in telemetry.spans()}
    failed = Counter(
        (span.name, by_id.get(span.parent.span_id) if span.parent else None)
        for span in telemetry.spans()
        if span.attributes.get("error.type", "").endswith("ProcessError")
    )
    reader = "invoke_agent reader"
    assert failed == {
        (AGENT, None): 1,
        ("execute_tool Agent", AGENT): 1,
        (reader, "execute_tool Agent"): 1,
        (CHAT, reader): 1,
    }
    # The first tool and both of the agent's responses had come to their end.
    assert len(telemetry.spans()) == 4 + 3


async def test_client_read_resumed_after_a_timeout(telemetry):
    """An app that stops waiting has not lost the turn."""
    transport = Playback(TURN[:3])
    async with sdk.ClaudeSDKClient(options(), transport) as client:
        await client.query("Weather in Paris?")
        with pytest.raises(TimeoutError):
            async with asyncio.timeout(0.05):
                async for _ in client.receive_response():
                    pass
        for message in TURN[3:]:
            await transport._queue.put(message)
        assert [message async for message in client.receive_response()]
    assert tree(telemetry.spans()) == ONE_TURN
    (run,) = runs(telemetry)
    assert "error.type" not in run
    assert run["gen_ai.usage.cost"] == 0.5


async def test_stopping_early(telemetry):
    """Leaving the loop ends the spans, without an error."""
    stream = sdk.query(prompt="Hi", options=options(), transport=Playback(TURN))
    async for message in stream:
        if isinstance(message, sdk.AssistantMessage):
            break
    await stream.aclose()
    # The SDK leaves what is behind ``query()`` for the event loop to close.
    del stream
    await asyncio.sleep(0.05)
    (run,) = runs(telemetry)
    assert "error.type" not in run


async def test_claude_code_records_itself(telemetry):
    """With Claude Code's own tracing on, a second set of spans is not added."""
    env = {
        "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
        "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
        "OTEL_TRACES_EXPORTER": "otlp",
    }
    assert await ask(TURN, env=env)
    assert not telemetry.spans()


@pytest.mark.parametrize("output", [False, 0, [], {"a": 1}])
async def test_structured_output(telemetry, output):
    """It is the answer also when it is false or empty."""
    await ask([says("m1", text("Done")), result(0.5, structured_output=output)])
    (run,) = runs(telemetry)
    (part,) = run["gen_ai.output.messages"][0]["parts"]
    assert json.loads(part["content"]) == output


async def test_options_used_twice(telemetry):
    """They are the app's, and each query records its tools once."""
    shared = options()
    before = repr(shared)
    for _ in range(2):
        stream = sdk.query(prompt="Hi", options=shared, transport=Playback(TURN))
        assert len([message async for message in stream]) == len(TURN)
    assert repr(shared) == before
    assert tree(telemetry.spans()) == {key: 2 * n for key, n in ONE_TURN.items()}
