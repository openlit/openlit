"""Claude Agent SDK: ``query()`` and ``ClaudeSDKClient``.

Claude Code runs in a process of its own, so nothing here sees its requests.
What it did is read from the messages it sends back: model responses, tool
calls, and the sub-agents that some of those calls start.

Tokens and cost are on the agent only. Claude Code reports them for a whole
turn. What it puts on each response has a placeholder for the output tokens,
and would be counted twice.
"""

import logging
import os
from collections import OrderedDict
from collections.abc import Mapping
from typing import Any
from weakref import WeakKeyDictionary

from opentelemetry.instrumentation.utils import is_instrumentation_enabled
from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.util.genai.invocation import AgentInvocation
from opentelemetry.util.genai.types import (
    Error,
    InputMessage,
    OutputMessage,
    ReasoningPart,
    ServerToolCallPart,
    TextPart,
    ToolCallResponsePart,
)
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._agents import answer, request, start_tool
from openlit._chat import get, number, text, tool_call, tool_result
from openlit._integration import Call, Integration
from openlit._media import set_cost
from openlit._semconv import (
    GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
    GEN_AI_USAGE_COST,
    GEN_AI_USAGE_COST_CURRENCY,
)

logger = logging.getLogger(__name__)

_FINISH_REASONS = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "max_tokens": "length",
    "tool_use": "tool_call",
}
# The tool that starts a sub-agent, by its current and its former name.
_SUBAGENT_TOOLS = ("Agent", "Task")
_REMEMBERED_SESSIONS = 1000
_END = object()


class _Loop:
    """One agent, the main one or a sub-agent: its responses and tool calls."""

    def __init__(self, run: "_Run", invocation: AgentInvocation, prompt: Any) -> None:
        self.run = run
        self.invocation = invocation
        self._tools: dict[str, Any] = {}
        self._chat: Any = None
        # The message the open response was last read from, and the id of the
        # response that ended last.
        self._last: Any = None
        self._ended_id: str | None = None
        self._parts: list[Any] = []
        self._begin_chat(request(prompt) if run.call.capture_content else [])

    def _begin_chat(self, messages: list[InputMessage]) -> None:
        """Start timing a response. If none comes, the span is never ended."""
        self._chat = self.run.call.handler.inference(
            GenAI.GenAiProviderNameValues.ANTHROPIC.value,
            request_model=self.run.model,
            context=self.invocation.context,
            _attach_to_context=False,
        )
        # What was added since the last response, not the whole history again.
        self._chat.input_messages = messages
        self._last = None
        self._parts = []

    def _end_chat(self, broken: BaseException | None = None) -> None:
        chat, message = self._chat, self._last
        self._chat = self._last = None
        reason = text(get(message, "stop_reason"))
        reason = _FINISH_REASONS.get(reason, reason)
        chat.conversation_id = self.run.session_id
        chat.response_id = self._ended_id = text(get(message, "message_id"))
        chat.finish_reasons = [reason] if reason else None
        # Claude Code words its own error messages as responses.
        if (model := text(get(message, "model"))) != "<synthetic>":
            chat.response_model_name = model
        if self._parts:
            chat.output_messages = [OutputMessage("assistant", self._parts, reason)]
        if error := text(get(message, "error")):
            chat.fail(Error(message=error, type=error))
        elif broken is not None and reason is None:
            chat.fail(broken)
        else:
            chat.stop()

    def on_response(self, message: Any) -> None:
        """Read a response. One with several blocks comes as several messages."""
        message_id = text(get(message, "message_id"))
        blocks = get(message, "content") or ()
        calls = [block for block in blocks if type(block).__name__ == "ToolUseBlock"]
        # The rest of a response that ended with its first tool call.
        is_rest = message_id is not None and message_id == self._ended_id
        if not is_rest:
            if self._last is not None and message_id != self._last.message_id:
                self._end_chat()
            if self._chat is None:
                self._begin_chat([])
            self._last = message
            if self.run.call.capture_content:
                self._parts.extend(filter(None, map(_part, blocks)))
            # Tools start now, and must not count towards the response's time.
            if calls:
                self._end_chat()
        for block in calls:
            self._start_tool(block)

    def _start_tool(self, block: Any) -> None:
        run = self.run
        tool = start_tool(
            run.call,
            block.name,
            block.input,
            call_id=block.id,
            context=self.invocation.context,
        )
        tool.conversation_id = run.session_id
        self._tools[block.id] = tool
        if block.name in _SUBAGENT_TOOLS:
            run.start_subagent(block, tool.context)

    def on_tool_results(self, message: Any) -> None:
        """End the tools whose results these are."""
        content = get(message, "content")
        results = [
            block
            for block in (content if isinstance(content, list) else ())
            if type(block).__name__ == "ToolResultBlock"
        ]
        parts = []
        for block in results:
            if (tool := self._tools.pop(block.tool_use_id, None)) is None:
                continue
            if self.run.call.capture_content:
                tool.tool_result = tool_result(block.content)
                parts.append(
                    ToolCallResponsePart(
                        object_to_any_value(block.content), block.tool_use_id
                    )
                )
            # A sub-agent in the background only reports that it has started.
            state = get(message, "tool_use_result")
            if (
                not isinstance(state, Mapping)
                or state.get("status") != "async_launched"
            ):
                self.run.end_subagent(block.tool_use_id, block.content)
            if block.is_error:
                # The text of the error is content.
                tool.fail(Error(message="", type="_OTHER"))
            else:
                tool.stop()
        if results and not self._tools:
            self._begin_chat([InputMessage("tool", parts)] if parts else [])

    def end(self, error: Error | BaseException | None = None) -> None:
        """End what is still open, then the agent itself.

        An exception means the connection broke, which cut short what was open.
        """
        broken = error if isinstance(error, BaseException) else None
        if self._last is not None:
            self._end_chat(broken)
        self._chat = None
        for tool in self._tools.values():
            if broken is None:
                tool.stop()
            else:
                tool.fail(broken)
        self._tools.clear()
        self.invocation.conversation_id = self.run.session_id
        if error is None:
            self.invocation.stop()
        else:
            self.invocation.fail(error)


def _part(block: Any) -> Any:
    """Convert one block of a response."""
    kind = type(block).__name__
    if kind == "TextBlock":
        return TextPart(block.text)
    if kind == "ThinkingBlock":
        return ReasoningPart(block.thinking)
    if kind == "ToolUseBlock":
        return tool_call(block.name, block.input, block.id)
    if kind == "ServerToolUseBlock":
        return ServerToolCallPart(
            block.name, object_to_any_value(block.input), block.id
        )
    return None


class _Run:
    """One ``query()``, or one turn of a client."""

    def __init__(self, call: Call, session: "_Session", prompt: Any) -> None:
        options = session.options
        self.call = call
        self.model = text(get(options, "model"))
        self._session = session
        self._agents = get(options, "agents") or {}
        self._subagents: dict[str, _Loop] = {}
        self._error: Error | None = None
        self.invocation = call.handler.invoke_local_agent(
            request_model=self.model,
            agent_name="claude-agent-sdk",
            conversation_id=self.session_id,
            _attach_to_context=False,
        )
        if call.capture_content:
            self.invocation.input_messages = request(prompt)
            system = get(options, "system_prompt")
            if isinstance(system, Mapping):
                system = system.get("append") or system.get("content")
            if isinstance(system, str) and system:
                self.invocation.system_instruction = [TextPart(system)]
        self._main = _Loop(self, self.invocation, prompt)

    @property
    def session_id(self) -> str | None:
        """Return the session's id, once Claude Code has said what it is."""
        return self._session.id

    def _loop(self, message: Any) -> _Loop | None:
        parent = get(message, "parent_tool_use_id")
        return self._main if parent is None else self._subagents.get(parent)

    def read(self, message: Any) -> None:
        """Record what one message says."""
        kind = type(message).__name__
        if kind == "AssistantMessage" and (loop := self._loop(message)):
            loop.on_response(message)
        elif kind == "UserMessage" and (loop := self._loop(message)):
            loop.on_tool_results(message)
        elif kind == "TaskNotificationMessage" and message.tool_use_id:
            self.end_subagent(message.tool_use_id, message.summary)
        elif kind == "ResultMessage":
            self._read_result(message)

    def start_subagent(self, block: Any, context: Any) -> None:
        """Start the agent that a tool call hands over to."""
        name = text(get(block.input, "subagent_type"))
        definition = self._agents.get(name)
        prompt = get(block.input, "prompt")
        invocation = self.call.handler.invoke_local_agent(
            agent_name=name,
            context=context,
            conversation_id=self.session_id,
            _attach_to_context=False,
        )
        invocation.agent_description = text(get(definition, "description"))
        if self.call.capture_content:
            invocation.input_messages = request(prompt)
            if system := text(get(definition, "prompt")):
                invocation.system_instruction = [TextPart(system)]
        self._subagents[block.id] = _Loop(self, invocation, prompt)

    def end_subagent(self, tool_use_id: str, result: Any) -> None:
        """End a sub-agent, if that is what the tool call started."""
        if loop := self._subagents.pop(tool_use_id, None):
            if self.call.capture_content:
                loop.invocation.output_messages = answer(result)
            loop.end()

    def _read_result(self, result: Any) -> None:
        invocation, usage = self.invocation, get(result, "usage")
        cached = number(get(usage, "cache_read_input_tokens")) or 0
        written = number(get(usage, "cache_creation_input_tokens")) or 0
        fresh = number(get(usage, "input_tokens"))
        # A streamed prompt can hold several turns, with a result for each.
        if fresh is not None:
            total = fresh + cached + written
            invocation.input_tokens = (invocation.input_tokens or 0) + total
            output = number(get(usage, "output_tokens")) or 0
            invocation.output_tokens = (invocation.output_tokens or 0) + output
            attributes = invocation.attributes
            for key, count in (
                (GenAI.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, cached),
                (GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS, written),
            ):
                attributes[key] = attributes.get(key, 0) + count
        cost = self._session.spend(number(get(result, "total_cost_usd")))
        if cost is not None:
            set_cost(invocation, invocation.attributes.get(GEN_AI_USAGE_COST, 0) + cost)
            invocation.attributes[GEN_AI_USAGE_COST_CURRENCY] = "USD"
        if reason := text(get(result, "stop_reason")):
            invocation.finish_reasons = [_FINISH_REASONS.get(reason, reason)]
        if self.call.capture_content:
            output = get(result, "structured_output")
            if output is None:
                output = get(result, "result")
            invocation.output_messages = answer(output)
        self._error = None
        if get(result, "is_error"):
            # A failed API request is reported as "success" with a status.
            kind = text(get(result, "subtype"))
            if kind in (None, "success"):
                kind = str(get(result, "api_error_status") or "_OTHER")
            self._error = Error(message=kind, type=kind)

    def end(self, error: BaseException | None = None) -> None:
        """End everything that is still open."""
        for loop in reversed(self._subagents.values()):
            loop.end(error)
        self._subagents.clear()
        self._main.end(self._error if error is None else error)


class _Session:
    """A connection to Claude Code, over which one or more runs happen."""

    def __init__(self, integration: "ClaudeAgentSDKInstrumentor", options: Any) -> None:
        self.options = options
        self.run: _Run | None = None
        self.last: Any = None
        self._totals = integration.session_totals
        resumed = text(get(options, "resume"))
        # A fork is a new session, with an id of its own.
        self.id = None if get(options, "fork_session") else resumed
        # What was spent before, which later totals include. None if unknown.
        self._spent: float | None = 0.0
        if resumed:
            self._spent = self._totals.get(resumed)
        self._continues = bool(get(options, "continue_conversation"))

    def see(self, message: Any) -> None:
        """Pick up the session's id, and notice when its totals start over."""
        kind = type(message).__name__
        if kind == "ConversationResetMessage":
            self._spent = 0.0
            return
        if kind == "SystemMessage" and message.subtype == "init":
            session_id = text(message.data.get("session_id"))
        elif kind == "ResultMessage":
            session_id = text(message.session_id)
        else:
            return
        self.id = session_id or self.id
        if self._continues:
            self._continues = False
            self._spent = self._totals.get(self.id)

    def spend(self, total: float | None) -> float | None:
        """Turn the running total into what was spent since the last one."""
        if not total:
            return None
        spent, self._spent = self._spent, total
        if self.id:
            self._totals[self.id] = total
            self._totals.move_to_end(self.id)
            if len(self._totals) > _REMEMBERED_SESSIONS:
                self._totals.popitem(last=False)
        if spent is None:
            return None
        # Older versions start from zero when they resume a session.
        return total - spent if total >= spent else total


def _guard(function: Any, *args: Any) -> Any:
    """Call ``function``. The app must never see a failure of ours."""
    try:
        return function(*args)
    except Exception:  # pylint: disable=broad-except
        logger.debug("Could not record a Claude Agent SDK message", exc_info=True)
        return None


def _records_itself(options: Any) -> bool:
    """Whether Claude Code was set up to export spans of its own."""
    env = {**os.environ, **(get(options, "env") or {})}
    return (
        env.get("CLAUDE_CODE_ENABLE_TELEMETRY") == "1"
        and env.get("CLAUDE_CODE_ENHANCED_TELEMETRY_BETA") == "1"
        and env.get("OTEL_TRACES_EXPORTER", "none") != "none"
    )


class ClaudeAgentSDKInstrumentor(Integration):
    """Instruments the Claude Agent SDK."""

    name = "claude_agent_sdk"
    requires = ("claude-agent-sdk >= 0.2",)

    def _instrument(self, **kwargs: Any) -> None:
        super()._instrument(**kwargs)
        self.session_totals: OrderedDict[str, float] = OrderedDict()
        self._sessions: WeakKeyDictionary[Any, _Session | None] = WeakKeyDictionary()
        # Behind ``query()``, so it does not matter how that was imported.
        self.wrap(
            "claude_agent_sdk._internal.client",
            "InternalClient.process_query",
            self._query,
        )
        client = "claude_agent_sdk.client"
        self.wrap(client, "ClaudeSDKClient.query", self._send)
        self.wrap(client, "ClaudeSDKClient.receive_messages", self._receive)
        self.wrap(client, "ClaudeSDKClient.receive_response", self._receive)
        self.wrap(client, "ClaudeSDKClient.disconnect", self._disconnect)

    def _query(self, wrapped, instance, args, kwargs):
        stream = wrapped(*args, **kwargs)
        call = Call(self, wrapped, instance, args, kwargs)
        options = call.params.get("options")
        if not is_instrumentation_enabled() or _records_itself(options):
            return stream
        session = _guard(_Session, self, options)
        run = _guard(_Run, call, session, _prompt(call.params.get("prompt")))
        return stream if run is None else self._follow(stream, session, run)

    @staticmethod
    async def _follow(stream, session, run):
        try:
            while True:
                # Claude Code is started in here, and is told the current span.
                with run.invocation.activate():
                    message = await anext(stream, _END)
                if message is _END:
                    return
                _guard(session.see, message)
                _guard(run.read, message)
                yield message
        except Exception as error:
            _guard(run.end, error)
            raise
        finally:
            _guard(run.end)
            await stream.aclose()

    def _session(self, client: Any) -> _Session | None:
        if client not in self._sessions:
            options = get(client, "options")
            session = None if _records_itself(options) else _Session(self, options)
            self._sessions[client] = session
        return self._sessions[client]

    async def _send(self, wrapped, instance, args, kwargs):
        call = Call(self, wrapped, instance, args, kwargs)
        enabled = is_instrumentation_enabled()
        session = _guard(self._session, instance) if enabled else None
        # Sent during a turn, a prompt is taken in by that turn.
        if session is None or session.run is not None:
            return await wrapped(*args, **kwargs)
        prompt = _prompt(call.params.get("prompt"))
        run = session.run = _guard(_Run, call, session, prompt)
        try:
            return await wrapped(*args, **kwargs)
        except BaseException as error:
            if run is not None:
                session.run = None
                run.invocation.fail(error)
            raise

    async def _receive(self, wrapped, instance, args, kwargs):
        stream = wrapped(*args, **kwargs)
        call = Call(self, wrapped, instance, args, kwargs)
        session = _guard(self._session, instance)
        try:
            async for message in stream:
                # ``receive_response`` reads from ``receive_messages``.
                if session is not None and session.last is not message:
                    session.last = message
                    _guard(self._read, session, message, call)
                yield message
        except Exception as error:
            # The connection broke. A read that is only cancelled can be resumed.
            if session is not None and session.run is not None:
                run, session.run = session.run, None
                _guard(run.end, error)
            raise
        finally:
            await stream.aclose()

    @staticmethod
    def _read(session: _Session, message: Any, call: Call) -> None:
        session.see(message)
        kind = type(message).__name__
        if session.run is None:
            # A turn nobody asked for, such as after work in the background.
            if kind != "AssistantMessage" or message.parent_tool_use_id:
                return
            session.run = _Run(call, session, None)
        session.run.read(message)
        if kind == "ResultMessage":
            run, session.run = session.run, None
            run.end()

    async def _disconnect(self, wrapped, instance, args, kwargs):
        session = self._sessions.pop(instance, None)
        if session is not None and session.run is not None:
            _guard(session.run.end)
        return await wrapped(*args, **kwargs)


def _prompt(prompt: Any) -> str | None:
    """Return a prompt that is text. A stream of them is the app's to read."""
    return prompt if isinstance(prompt, str) else None
