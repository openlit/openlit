"""Letta: messages sent to its agents, and their memory."""

from typing import Any

from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.util.genai.types import (
    Error,
    InputMessage,
    OutputMessage,
    ReasoningPart,
    TextPart,
    ToolCallResponsePart,
)

from openlit._chat import (
    client_server,
    content_parts,
    get,
    input_messages,
    number,
    text,
    tool_call,
)
from openlit._database import server_attributes
from openlit._integration import Call, Integration, Patch, SpanInvocation, outermost
from openlit._memory import (
    CREATE,
    DELETE,
    SEARCH,
    UPDATE,
    set_records,
    start_memory,
)
from openlit._semconv import (
    GEN_AI_MEMORY_RECORD_COUNT,
    GEN_AI_MEMORY_RECORD_ID,
    GEN_AI_MEMORY_STORE_ID,
)

_FINISH_REASONS = {"end_turn": "stop", "max_tokens_exceeded": "length"}


def _start_agent(call: Call) -> Any:
    params = call.params
    agent_id = text(params.get("agent_id"))
    conversation_id = text(params.get("conversation_id"))
    # In place of a conversation Letta takes "default", or an agent's id.
    if conversation_id and conversation_id.startswith("agent-"):
        agent_id, conversation_id = agent_id or conversation_id, None
    invocation = call.handler.invoke_remote_agent(
        "letta",
        request_model=text(params.get("override_model")),
        conversation_id=None if conversation_id == "default" else conversation_id,
        _attach_to_context=False,
        **client_server(call.instance),
    )
    invocation.agent_id = agent_id
    if call.capture_content:
        sent = params.get("input")
        if isinstance(sent, (list, tuple)):
            messages = [InputMessage("user", content_parts(sent))]
        else:
            messages = input_messages(sent)
        invocation.input_messages = messages + input_messages(params.get("messages"))
    return invocation


class _AgentReply:
    """Reads an agent's messages, whether they come together or as a stream."""

    def __init__(self, call: Call) -> None:
        self._call = call
        self.usage: Any = None
        self.stop_reason: Any = None
        self._error: Any = None
        self._messages: dict[tuple[Any, Any], dict[str, Any]] = {}

    def add(self, chunk: Any) -> None:
        """Read one message, or one piece of it."""
        kind = get(chunk, "message_type")
        if kind == "usage_statistics":
            self.usage = chunk
        elif kind == "stop_reason":
            self.stop_reason = get(chunk, "stop_reason")
        elif kind == "error_message":
            self._error = chunk
        elif self._call.capture_content:
            self._add_message(kind, chunk)

    def _add_message(self, kind: Any, chunk: Any) -> None:
        # Pieces of one message share its id.
        state = self._messages.setdefault(
            (get(chunk, "id"), kind), {"text": "", "name": None, "call_id": None}
        )
        if kind == "assistant_message":
            for part in content_parts(get(chunk, "content")):
                state["text"] += get(part, "content") or ""
        elif kind == "reasoning_message":
            state["text"] += get(chunk, "reasoning") or ""
        elif kind in ("tool_call_message", "approval_request_message"):
            state["name"] = state["name"] or get(chunk, "tool_call", "name")
            call_id = get(chunk, "tool_call", "tool_call_id")
            state["call_id"] = state["call_id"] or call_id
            state["text"] += get(chunk, "tool_call", "arguments") or ""
        elif kind == "tool_return_message":
            state["call_id"] = get(chunk, "tool_call_id")
            state["text"] += get(chunk, "tool_return") or ""

    def finish(self, invocation: Any) -> None:
        """Record the whole reply."""
        usage = self.usage
        invocation.input_tokens = number(get(usage, "prompt_tokens"))
        invocation.output_tokens = number(get(usage, "completion_tokens"))
        invocation.cache_read_input_tokens = number(get(usage, "cached_input_tokens"))
        invocation.cache_write_input_tokens = number(get(usage, "cache_write_tokens"))
        reason = text(self.stop_reason)
        if reason:
            reason = _FINISH_REASONS.get(reason, reason)
            invocation.finish_reasons = [reason]
        # One answer, with everything the agent did on the way to it.
        parts = [
            part
            for (_, kind), state in self._messages.items()
            if (part := _part(kind, state))
        ]
        if parts:
            invocation.output_messages = [OutputMessage("assistant", parts, reason)]
        # A stream reports a failed run in its last message.
        if self._error is not None:
            invocation.fail(
                Error(
                    message=text(get(self._error, "message")),
                    type=text(get(self._error, "error_type")) or "_OTHER",
                )
            )


class _AgentStream(_AgentReply):
    """Reads an agent's messages from a stream."""

    def finish(self, invocation: Any) -> None:
        """Record the whole reply."""
        invocation.request_stream = True
        super().finish(invocation)


def _part(kind: Any, state: dict[str, Any]) -> Any:
    content, call_id = state["text"], state["call_id"]
    if kind == "assistant_message":
        return TextPart(content)
    if kind == "reasoning_message":
        return ReasoningPart(content)
    if kind in ("tool_call_message", "approval_request_message"):
        return tool_call(state["name"], content, call_id)
    if kind == "tool_return_message":
        return ToolCallResponsePart(content, call_id)
    return None


def _finish_agent(invocation: Any, response: Any, call: Call) -> None:
    reply = _AgentReply(call)
    for message in get(response, "messages") or ():
        reply.add(message)
    reply.usage = get(response, "usage")
    reply.stop_reason = get(response, "stop_reason", "stop_reason")
    reply.finish(invocation)


def _describe_memory(record: str | None = None):
    """Describe a memory call, given the argument that names the record."""

    def describe(call: Call) -> dict[str, Any]:
        params = call.params
        record_id = text(params.get(record))
        batch = params.get("passages")
        return {
            GenAI.GEN_AI_PROVIDER_NAME: "letta",
            GenAI.GEN_AI_AGENT_ID: text(params.get("agent_id")),
            GEN_AI_MEMORY_STORE_ID: text(params.get("archive_id")),
            GEN_AI_MEMORY_RECORD_ID: record_id,
            GEN_AI_MEMORY_RECORD_COUNT: len(batch)
            if isinstance(batch, list)
            else (1 if record_id else None),
            **server_attributes(get(call.instance, "_client", "base_url")),
        }

    return describe


def _finish_passages(invocation: SpanInvocation, response: Any, call: Call) -> None:
    results = get(response, "results") if hasattr(response, "results") else response
    if not isinstance(results, list):
        results = [results]
    records = []
    for item in results:
        passage = get(item, "passage") or item
        records.append(
            {
                "id": get(passage, "id"),
                "content": get(passage, "text") or get(passage, "content"),
                "score": get(item, "score"),
                "metadata": get(passage, "metadata"),
            }
        )
    set_records(invocation, records, call)


# Module under letta_client.resources, method, operation, the argument that
# names the record, and how to read the result.
_MEMORY = (
    ("agents.passages", "Passages", "create", CREATE, None, _finish_passages),
    ("agents.passages", "Passages", "search", SEARCH, None, _finish_passages),
    ("agents.passages", "Passages", "delete", DELETE, "memory_id", None),
    ("agents.blocks", "Blocks", "update", UPDATE, "block_label", None),
    ("archives.passages", "Passages", "create", CREATE, None, _finish_passages),
    ("archives.passages", "Passages", "create_many", CREATE, None, _finish_passages),
    ("archives.passages", "Passages", "delete", DELETE, "passage_id", None),
    ("passages", "Passages", "search", SEARCH, None, _finish_passages),
)
_AGENT = (
    ("agents.messages", "create"),
    ("agents.messages", "stream"),
    ("conversations.messages", "create"),
    ("conversations.messages", "stream"),
)


class LettaInstrumentor(Integration):
    """Records Letta agent runs and the archival and core memory they use."""

    name = "letta"
    requires = ("letta-client >= 1.0.0",)
    lazy = True
    patches = [
        patch
        for kind in ("", "Async")
        for patch in (
            *(
                Patch(
                    f"letta_client.resources.{module}",
                    f"{kind}MessagesResource.{method}",
                    outermost(_start_agent),
                    _finish_agent,
                    _AgentStream,
                )
                for module, method in _AGENT
            ),
            # Starts a run in the background and answers before it finishes.
            Patch(
                "letta_client.resources.agents.messages",
                f"{kind}MessagesResource.create_async",
                outermost(_start_agent),
            ),
            *(
                Patch(
                    f"letta_client.resources.{module}",
                    f"{kind}{resource}Resource.{method}",
                    start_memory(operation, _describe_memory(record)),
                    finish,
                )
                for module, resource, method, operation, record, finish in _MEMORY
            ),
        )
    ]
