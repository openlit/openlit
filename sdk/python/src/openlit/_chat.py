"""Reads chat requests and responses in the OpenAI shape most providers share.

Providers with their own shape reuse the helpers and write only what differs.
"""

import json
from collections.abc import Callable, Mapping, Sequence
from typing import Any
from urllib.parse import urlparse

from opentelemetry.util.genai.invocation import InferenceInvocation
from opentelemetry.util.genai.types import (
    BlobPart,
    FilePart,
    FunctionToolDefinition,
    InputMessage,
    OutputMessage,
    ReasoningPart,
    TextPart,
    ToolCallRequestPart,
    ToolCallResponsePart,
    UriPart,
)
from opentelemetry.util.genai.utils import image_from_url, object_to_any_value

from openlit._integration import Call


def get(value: Any, *path: str) -> Any:
    """Follow ``path`` through objects and mappings alike, or return None."""
    for name in path:
        if value is None:
            return None
        if isinstance(value, Mapping):
            value = value.get(name)
        else:
            value = getattr(value, name, None)
    return value


def number(value: Any) -> Any:
    """Return ``value`` if it is a number, dropping sentinels like NOT_GIVEN."""
    is_number = isinstance(value, (int, float)) and not isinstance(value, bool)
    return value if is_number else None


def text(value: Any) -> str | None:
    """Return ``value`` if it is text, or the text behind an enum."""
    value = getattr(value, "value", value)
    return value if isinstance(value, str) and value else None


def server(url: Any) -> dict[str, Any]:
    """Return the server arguments the GenAI handler takes, from a base URL."""
    if not url:
        return {}
    parsed = urlparse(str(url))
    if not parsed.hostname:
        return {}
    port = parsed.port or (80 if parsed.scheme == "http" else 443)
    return {"server_address": parsed.hostname, "server_port": port}


def client_server(instance: Any) -> dict[str, Any]:
    """Find the server of a client generated the way OpenAI's is."""
    return server(get(instance, "_client", "base_url") or get(instance, "base_url"))


def _other_part(item: Any) -> Any:
    """Describe a part that is not text, without the bytes in it."""
    kind = text(get(item, "type"))
    if kind is None:
        return None
    mime = text(get(item, "mime_type") or get(item, "source", "media_type"))
    if kind in ("image", "audio", "input_audio", "video"):
        return BlobPart(mime_type=mime, modality=kind.removeprefix("input_"))
    if kind == "resource_link" and (uri := get(item, "uri")):
        return UriPart(mime_type=mime, modality="document", uri=str(uri))
    if file_id := text(get(item, "file_id") or get(item, "file", "file_id")):
        return FilePart(mime_type=mime, modality="document", file_id=file_id)
    return {"type": "_OTHER", "type_original": kind}


def content_parts(content: Any) -> list[Any]:
    """Convert message content: text, or a list of parts."""
    if isinstance(content, str):
        return [TextPart(content)] if content else []
    # Reading an iterator here would use up the app's own input.
    if not isinstance(content, Sequence) or isinstance(content, (bytes, bytearray)):
        return []
    parts: list[Any] = []
    for item in content:
        if isinstance(item, str):
            parts.append(TextPart(item))
        elif isinstance(value := get(item, "text"), str):
            parts.append(TextPart(value))
        elif isinstance(value := get(item, "thinking"), str):
            parts.append(ReasoningPart(value))
        elif (
            text(get(item, "type")) == "refusal"
            and isinstance(value := get(item, "refusal"), str)
            and value
        ):
            parts.append(TextPart(value))
        elif text(get(item, "type")) == "tool_use":
            parts.append(
                tool_call(get(item, "name"), get(item, "input"), get(item, "id"))
            )
        elif text(get(item, "type")) == "tool_result":
            result = object_to_any_value(get(item, "content"))
            parts.append(ToolCallResponsePart(result, get(item, "tool_use_id")))
        elif image := get(item, "image_url"):
            url = image if isinstance(image, str) else get(image, "url")
            if isinstance(url, str) and (part := image_from_url(url)):
                parts.append(part)
        elif part := _other_part(item):
            parts.append(part)
    return parts


def tool_result(content: Any, value: Any = None) -> Any:
    """Convert a tool's result that is made of content blocks.

    ``value`` is the structured data a tool returns next to them.
    """
    if isinstance(content, str):
        return content
    result: dict[str, Any] = {}
    if value is not None:
        result["value"] = object_to_any_value(value)
    if parts := content_parts(content):
        result["parts"] = parts
    return result or None


def tool_call(name: Any, arguments: Any, call_id: Any = None) -> ToolCallRequestPart:
    """Build a tool call, decoding arguments sent as JSON text."""
    if isinstance(arguments, str):
        try:
            arguments = json.loads(arguments)
        except ValueError:
            pass
    return ToolCallRequestPart(
        arguments=object_to_any_value(arguments), name=name or "", id=call_id
    )


def message_parts(message: Any) -> list[Any]:
    """Convert everything one message carries."""
    parts: list[Any] = []
    reasoning = get(message, "reasoning_content") or get(message, "reasoning")
    if isinstance(reasoning, str) and reasoning:
        parts.append(ReasoningPart(reasoning))
    content = get(message, "content")
    if text(get(message, "role")) == "tool":
        call_id = get(message, "tool_call_id")
        parts.append(ToolCallResponsePart(object_to_any_value(content), call_id))
    else:
        parts.extend(content_parts(content))
        refusal = get(message, "refusal")
        if isinstance(refusal, str) and refusal:
            parts.append(TextPart(refusal))
    for call in get(message, "tool_calls") or ():
        function = get(call, "function")
        parts.append(
            tool_call(
                get(function, "name"), get(function, "arguments"), get(call, "id")
            )
        )
    return parts


def input_messages(messages: Any) -> list[InputMessage]:
    """Convert a request's messages."""
    if isinstance(messages, str):
        return [InputMessage("user", [TextPart(messages)])]
    if not isinstance(messages, Sequence):
        return []
    return [
        InputMessage(text(get(message, "role")) or "user", message_parts(message))
        for message in messages
    ]


def tool_definitions(tools: Any) -> list[FunctionToolDefinition] | None:
    """Convert tools, nested under ``function`` or flat."""
    if not isinstance(tools, Sequence):
        return None
    found = []
    for tool in tools:
        function = get(tool, "function") or tool
        if name := get(function, "name"):
            schema = get(function, "parameters") or get(function, "input_schema")
            found.append(
                FunctionToolDefinition(
                    name=name,
                    description=get(function, "description"),
                    parameters=object_to_any_value(schema),
                )
            )
    return found or None


# What the conventions call the finish reasons of OpenAI and Anthropic.
_FINISH_REASONS = {
    "tool_calls": "tool_call",
    "function_call": "tool_call",
    "tool_use": "tool_call",
    "tooluse": "tool_call",
    "end_turn": "stop",
    "endturn": "stop",
    "stop_sequence": "stop",
    "max_tokens": "length",
    "cancelled": "interrupted",
}


def finish_reason(value: Any) -> str | None:
    """Use the conventions' name for a finish reason."""
    value = (text(value) or "").lower().replace("-", "_")
    return _FINISH_REASONS.get(value, value) or None


def output_type(response_format: Any) -> str | None:
    """Return what kind of answer a request asks for."""
    kind = text(get(response_format, "type"))
    return "json" if kind in ("json_object", "json_schema") else kind


def read_request(invocation: InferenceInvocation, call: Call) -> None:
    """Record the model settings and messages of a request."""
    params = call.params
    invocation.temperature = number(params.get("temperature"))
    invocation.top_p = number(params.get("top_p"))
    invocation.top_k = number(params.get("top_k"))
    invocation.frequency_penalty = number(params.get("frequency_penalty"))
    invocation.presence_penalty = number(params.get("presence_penalty"))
    seed = params.get("seed")
    invocation.seed = number(params.get("random_seed") if seed is None else seed)
    invocation.max_tokens = number(
        params.get("max_completion_tokens") or params.get("max_tokens")
    )
    stop = params.get("stop") or params.get("stop_sequences")
    if isinstance(stop, (str, list, tuple)):
        invocation.stop_sequences = [stop] if isinstance(stop, str) else list(stop)
    invocation.request_service_tier = text(params.get("service_tier"))
    invocation.reasoning_level = text(params.get("reasoning_effort"))
    invocation.output_type = output_type(params.get("response_format"))
    if (count := number(params.get("n"))) and count > 1:
        invocation.request_choice_count = count
    if call.capture_content:
        invocation.input_messages = input_messages(
            params.get("messages") or params.get("prompt")
        )
        invocation.tool_definitions = tool_definitions(params.get("tools"))


def read_usage(invocation: InferenceInvocation, usage: Any) -> None:
    """Record token counts. Input tokens include the cached ones."""
    if usage is None:
        return
    invocation.input_tokens = number(get(usage, "prompt_tokens"))
    invocation.output_tokens = number(get(usage, "completion_tokens"))
    cached = number(get(usage, "prompt_tokens_details", "cached_tokens"))
    # Some providers list cached tokens beside the totals.
    invocation.cache_read_input_tokens = (
        number(get(usage, "cache_read_input_tokens")) if cached is None else cached
    )
    invocation.cache_write_input_tokens = number(
        get(usage, "cache_created_input_tokens")
    )
    invocation.thinking_tokens = number(
        get(usage, "completion_tokens_details", "reasoning_tokens")
    )


def note_hour_cache(invocation: Any, usage: Any) -> None:
    """Tell what prices the span how many cache writes last an hour.

    They cost more than the others, and the conventions have no attribute for them.
    """
    by_lifetime = get(usage, "cache_creation") or get(
        usage, "prompt_tokens_details", "cache_creation_token_details"
    )
    tokens = number(get(by_lifetime, "ephemeral_1h_input_tokens"))
    if tokens is None:  # Bedrock has a list.
        tokens = sum(
            number(get(written, "inputTokens")) or 0
            for written in get(usage, "cacheDetails") or ()
            if get(written, "ttl") == "1h"
        )
    if tokens:
        invocation.span._openlit_hour_cache_write = tokens


def read_response(invocation: InferenceInvocation, response: Any, call: Call) -> None:
    """Record a complete response."""
    invocation.response_id = text(get(response, "id"))
    invocation.response_model_name = text(get(response, "model"))
    invocation.response_service_tier = text(get(response, "service_tier"))
    read_usage(invocation, get(response, "usage"))
    choices = get(response, "choices") or ()
    invocation.finish_reasons = [
        reason
        for choice in choices
        if (reason := finish_reason(get(choice, "finish_reason")))
    ]
    if call.capture_content:
        invocation.output_messages = [
            OutputMessage(
                text(get(choice, "message", "role")) or "assistant",
                message_parts(
                    get(choice, "message") or {"content": get(choice, "text")}
                ),
                finish_reason(get(choice, "finish_reason")),
            )
            for choice in choices
        ]


def _brings_output(delta: Any) -> bool:
    """Tell a piece of the answer from an event with only a role, id or totals."""
    if any(get(delta, name) for name in ("reasoning_content", "reasoning", "refusal")):
        return True
    if any(getattr(p, "content", True) for p in content_parts(get(delta, "content"))):
        return True
    if get(delta, "images") or get(delta, "audio", "data"):
        return True
    return any(
        get(call, "function", "name") or get(call, "function", "arguments")
        for call in get(delta, "tool_calls") or ()
    )


class ChatStream:
    """Puts a streamed response back together."""

    has_output = False

    def __init__(self, call: Call) -> None:
        self._capture = call.capture_content
        self._id = self._model = self._usage = self._tier = None
        self._choices: dict[int, dict[str, Any]] = {}

    def add(self, chunk: Any) -> None:
        """Read one chunk."""
        self._id = self._id or get(chunk, "id")
        self._model = self._model or get(chunk, "model")
        self._tier = self._tier or get(chunk, "service_tier")
        self._usage = get(chunk, "usage") or self._usage
        for choice in get(chunk, "choices") or ():
            state = self._choices.setdefault(
                get(choice, "index") or 0,
                {
                    "text": [],
                    "reasoning": [],
                    "tools": {},
                    "tool": None,
                    "finish": None,
                },
            )
            state["finish"] = get(choice, "finish_reason") or state["finish"]
            delta = get(choice, "delta") or {"content": get(choice, "text")}
            self.has_output = self.has_output or _brings_output(delta)
            if self._capture:
                self._add_delta(state, delta)

    @staticmethod
    def _add_delta(state: dict[str, Any], delta: Any) -> None:
        for part in content_parts(get(delta, "content")):
            kind = "reasoning" if isinstance(part, ReasoningPart) else "text"
            if isinstance(part, (TextPart, ReasoningPart)):
                state[kind].append(part.content)
        reasoning = get(delta, "reasoning_content") or get(delta, "reasoning")
        if isinstance(reasoning, str):
            state["reasoning"].append(reasoning)
        refusal = get(delta, "refusal")
        if isinstance(refusal, str) and refusal:
            state["text"].append(refusal)
        for call in get(delta, "tool_calls") or ():
            tool = state["tool"] = _find_tool(state, call)
            tool["id"] = tool["id"] or get(call, "id")
            tool["name"] = tool["name"] or get(call, "function", "name")
            arguments = get(call, "function", "arguments")
            if arguments:
                tool["arguments"].append(
                    arguments if isinstance(arguments, str) else json.dumps(arguments)
                )

    def finish(self, invocation: InferenceInvocation) -> None:
        """Record the whole response."""
        invocation.response_id = text(self._id)
        invocation.response_model_name = text(self._model)
        invocation.response_service_tier = text(self._tier)
        read_usage(invocation, self._usage)
        states = [state for _, state in sorted(self._choices.items())]
        reasons = [finish_reason(state["finish"]) for state in states]
        invocation.finish_reasons = [reason for reason in reasons if reason]
        if not self._capture:
            return
        messages = []
        for state, reason in zip(states, reasons, strict=True):
            parts: list[Any] = []
            if state["reasoning"]:
                parts.append(ReasoningPart("".join(state["reasoning"])))
            if state["text"]:
                parts.append(TextPart("".join(state["text"])))
            parts.extend(
                tool_call(tool["name"], "".join(tool["arguments"]), tool["id"])
                for tool in state["tools"].values()
            )
            messages.append(OutputMessage("assistant", parts, reason))
        invocation.output_messages = messages


def _find_tool(state: dict[str, Any], call: Any) -> dict[str, Any]:
    """Return the tool call that a piece of one belongs to, or a new one."""
    tools, key = state["tools"], get(call, "index")
    if key is None:
        # Not every provider numbers them.
        if call_id := get(call, "id"):
            for tool in tools.values():
                if tool["id"] == call_id:
                    return tool
        named = call_id or get(call, "function", "name")
        if state["tool"] is not None and not named:
            return state["tool"]
        key = ("unnumbered", len(tools))
    return tools.setdefault(key, {"id": None, "name": None, "arguments": []})


def start_chat(
    provider: str,
    *,
    find_server: Callable[[Any], dict[str, Any]] = client_server,
    operation: str | None = None,
) -> Callable[[Call], InferenceInvocation]:
    """Build the ``start`` of a chat patch."""

    def start(call: Call) -> InferenceInvocation:
        invocation = call.handler.inference(
            provider,
            request_model=text(call.params.get("model")),
            operation_name=operation,
            _attach_to_context=False,
            **find_server(call.instance),
        )
        read_request(invocation, call)
        return invocation

    return start


def start_remote_agent(
    provider: str, *, find_server: Callable[[Any], dict[str, Any]] = client_server
) -> Callable[[Call], Any]:
    """Build the ``start`` of a patch that calls an agent hosted by the provider."""

    def start(call: Call) -> Any:
        invocation = call.handler.invoke_remote_agent(
            provider,
            request_model=text(call.params.get("model")),
            _attach_to_context=False,
            **find_server(call.instance),
        )
        invocation.agent_id = text(call.params.get("agent_id"))
        read_request(invocation, call)
        return invocation

    return start


def start_embeddings(
    provider: str, find_server: Callable[[Any], dict[str, Any]] = client_server
) -> Callable[[Call], Any]:
    """Build the ``start`` of an embeddings patch."""

    def start(call: Call) -> Any:
        invocation = call.handler.embedding(
            provider,
            request_model=text(call.params.get("model")),
            _attach_to_context=False,
            **find_server(call.instance),
        )
        invocation.dimension_count = number(call.params.get("dimensions"))
        encoding = text(call.params.get("encoding_format"))
        invocation.encoding_formats = [encoding] if encoding else None
        return invocation

    return start


def finish_embeddings(invocation: Any, response: Any, _call: Call) -> None:
    """Record an embeddings response."""
    invocation.response_model_name = text(get(response, "model"))
    usage = get(response, "usage")
    invocation.input_tokens = number(
        get(usage, "prompt_tokens") or get(usage, "total_tokens")
    )
