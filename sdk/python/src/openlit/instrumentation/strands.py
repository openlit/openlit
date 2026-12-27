"""Strands Agents: agents, tools, graphs and swarms.

Strands' own spans have other names, no model in them, and one more for every
loop step, so ours are recorded instead and theirs are turned off. Model calls
go through a provider's client, except for the few nothing else covers.
"""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

from opentelemetry.trace import get_current_span
from opentelemetry.util.genai.types import (
    Error,
    InputMessage,
    OutputMessage,
    TextPart,
    ToolCallResponsePart,
)
from opentelemetry.util.genai.utils import object_to_any_value

from openlit._agents import describe_tools, start_tool
from openlit._chat import finish_reason, get, text, tool_call, tool_result
from openlit._integration import Call, Integration, Patch
from openlit.instrumentation.mcp import BorrowedSpan

# Providers whose client nothing else records.
_UNCOVERED = ("llamaapi", "llamacpp", "sagemaker", "writer")
_FINISH_REASONS = {
    "end_turn": "stop",
    "stop_sequence": "stop",
    "tool_use": "tool_call",
    "max_tokens": "length",
    "guardrail_intervened": "content_filter",
    "content_filtered": "content_filter",
}


def _parts(blocks: Any) -> list[Any]:
    """Convert Strands' content blocks. Media is left out."""
    parts: list[Any] = []
    for block in blocks if isinstance(blocks, list) else ():
        if isinstance(value := get(block, "text"), str):
            parts.append(TextPart(value))
        elif use := get(block, "toolUse"):
            parts.append(
                tool_call(get(use, "name"), get(use, "input"), get(use, "toolUseId"))
            )
        elif result := get(block, "toolResult"):
            content = object_to_any_value(get(result, "content"))
            parts.append(ToolCallResponsePart(content, get(result, "toolUseId")))
    return parts


def _messages(prompt: Any) -> list[InputMessage]:
    """Convert a prompt: text, content blocks or whole messages."""
    if isinstance(prompt, str):
        return [InputMessage("user", [TextPart(prompt)])]
    if not isinstance(prompt, list) or not prompt:
        return []
    if not get(prompt[0], "role"):
        return [InputMessage("user", _parts(prompt))]
    return [InputMessage(m["role"], _parts(m.get("content"))) for m in prompt]


def _tools(specs: Any) -> Any:
    return describe_tools(
        {**spec, "parameters": get(spec, "inputSchema", "json")} for spec in specs or ()
    )


class _Last:
    """Keeps the last event of a kind, which holds the result."""

    def __init__(self, read: Callable[[Any], Any], finish: Callable[..., None]):
        self._read = read
        self._finish = finish
        self._value: Any = None

    def add(self, event: Any) -> None:
        """Look at one event."""
        value = self._read(event)
        self._value = self._value if value is None else value

    def finish(self, invocation: Any) -> None:
        """Record the result, if there was one."""
        if self._value is not None:
            self._finish(invocation, self._value)


def _reader(read: Callable[[Any], Any], finish: Callable[..., None]) -> Any:
    return lambda call: _Last(read, lambda *result: finish(*result, call))


def _model_key(model: Any) -> tuple[str | None, str | None]:
    # pylint: disable=import-outside-toplevel
    from strands.models._provider_name import _model_key as model_key

    return model_key(model)


def _record_usage(invocation: Any, usage: Any) -> None:
    # pylint: disable=import-outside-toplevel
    from strands.telemetry.metrics import _total_prompt_tokens

    if usage and usage.get("totalTokens"):
        invocation.input_tokens = _total_prompt_tokens(usage)
        invocation.output_tokens = usage["outputTokens"]


def _start_agent(call: Call) -> Any:
    agent = call.instance
    invocation = call.handler.invoke_local_agent(
        agent_name=agent.name,
        request_model=_model_key(agent.model)[1],
        conversation_id=text(get(agent, "_session_manager", "session_id")),
        _attach_to_context=False,
    )
    if agent.agent_id != "default":
        invocation.agent_id = agent.agent_id
    invocation.agent_description = text(agent.description)
    invocation.tool_definitions = _tools(
        agent.tool_registry.get_all_tools_config().values()
    )
    if call.capture_content:
        invocation.input_messages = _messages(call.params.get("prompt"))
        if isinstance(agent.system_prompt, str):
            invocation.system_instruction = [TextPart(agent.system_prompt)]
    return invocation


def _finish_agent(invocation: Any, result: Any, call: Call) -> None:
    reason = _FINISH_REASONS.get(result.stop_reason, result.stop_reason)
    invocation.finish_reasons = [reason]
    # The agent's own counter goes on from one run to the next.
    run = result.metrics.latest_agent_invocation
    _record_usage(invocation, get(run, "usage"))
    if call.capture_content:
        parts = _parts(get(result.message, "content"))
        invocation.output_messages = [OutputMessage("assistant", parts, reason)]


def _start_team(call: Call) -> Any:
    name = text(get(call.instance, "id")) or ""
    invocation = call.handler.workflow(
        None if name.startswith("default_") else name, _attach_to_context=False
    )
    if call.capture_content:
        invocation.input_messages = _messages(call.params.get("task"))
    return invocation


def _finish_team(invocation: Any, result: Any, _call: Call) -> None:
    if (status := get(result, "status", "value")) == "failed":
        invocation.fail(Error(message=status, type=status))


def _start_tool(call: Call) -> Any:
    context = call.params["ctx"]
    use = context.tool_use
    return start_tool(
        call,
        use["name"],
        use.get("input"),
        description=get(context.tool, "tool_spec", "description"),
        call_id=use.get("toolUseId"),
    )


def _finish_tool(invocation: Any, event: Any, call: Call) -> None:
    result = event.tool_result
    if call.capture_content:
        content = result.get("content") or ()
        data = [block["json"] for block in content if "json" in block]
        invocation.tool_result = tool_result(content, data[0] if data else None)
    if event.exception:
        invocation.fail(event.exception)
    elif result.get("status") == "error":
        invocation.fail(Error(message="", type="_OTHER"))


def _start_model(call: Call) -> Any:
    model = call.instance._model
    modules = [cls.__module__ for cls in type(model).__mro__]
    providers = [
        module.removeprefix("strands.models.")
        for module in modules
        if module.startswith("strands.models.") and module != "strands.models.model"
    ]
    if providers and providers[0] not in _UNCOVERED:
        return None
    provider, model_id = _model_key(model)
    invocation = call.handler.inference(
        provider or type(model).__name__,
        request_model=model_id,
        _attach_to_context=False,
    )
    params = call.params
    invocation.tool_definitions = _tools(params.get("tool_specs"))
    if call.capture_content:
        invocation.input_messages = _messages(params.get("messages"))
        if isinstance(prompt := params.get("system_prompt"), str):
            invocation.system_instruction = [TextPart(prompt)]
    return invocation


def _finish_model(invocation: Any, stop: Any, call: Call) -> None:
    stop_reason, message, usage, _metrics = stop
    reason = finish_reason(_FINISH_REASONS.get(stop_reason, stop_reason))
    invocation.finish_reasons = [reason]
    _record_usage(invocation, usage)
    invocation.cache_read_input_tokens = get(usage, "cacheReadInputTokens")
    invocation.cache_write_input_tokens = get(usage, "cacheWriteInputTokens")
    if call.capture_content:
        parts = _parts(get(message, "content"))
        invocation.output_messages = [OutputMessage("assistant", parts, reason)]


_RESULT = _reader(lambda event: get(event, "result"), _finish_agent)
_TEAM_RESULT = _reader(lambda event: get(event, "result"), _finish_team)
_TOOL_RESULT = _reader(
    lambda event: event if hasattr(event, "tool_result") else None, _finish_tool
)
_MODEL_RESULT = _reader(lambda event: get(event, "stop"), _finish_model)


class _SameSpan(BorrowedSpan):
    """Our span, given to Strands wherever it asks for one of its own."""

    def set_status(self, *args: Any, **kwargs: Any) -> None:
        """Ignore it: Strands recovers from some of the errors it reports."""


class _SameSpanTracer:
    """Replaces the tracer Strands opens its spans with."""

    def start_span(self, *_args: Any, **_kwargs: Any) -> Any:
        """Open nothing."""
        return _SameSpan(get_current_span())

    @contextmanager
    def start_as_current_span(self, *_args: Any, **_kwargs: Any) -> Iterator[Any]:
        """Open nothing."""
        yield self.start_span()


class StrandsInstrumentor(Integration):
    """Records Strands agents."""

    name = "strands"
    requires = ("strands-agents >= 1.71.0",)
    patches = [
        Patch(
            "strands.agent.agent", "Agent.stream_async", _start_agent, stream=_RESULT
        ),
        Patch(
            "strands.multiagent.graph",
            "Graph.stream_async",
            _start_team,
            stream=_TEAM_RESULT,
        ),
        Patch(
            "strands.multiagent.swarm",
            "Swarm.stream_async",
            _start_team,
            stream=_TEAM_RESULT,
        ),
        Patch(
            "strands.tools.executors._executor",
            "_run_tool",
            _start_tool,
            stream=_TOOL_RESULT,
        ),
        Patch(
            "strands.models._model_proxy",
            "ModelProxy.stream",
            _start_model,
            stream=_MODEL_RESULT,
        ),
    ]

    def _instrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from strands.telemetry.tracer import get_tracer

        super()._instrument(**kwargs)
        # Every agent holds this same object, so it is silenced in place.
        tracer = get_tracer()
        self._silenced = (tracer, dict(vars(tracer)))
        tracer.tracer = _SameSpanTracer()
        for name in dir(type(tracer)):
            if name.startswith("start_"):
                setattr(tracer, name, tracer.tracer.start_span)
            elif name.startswith("end_"):
                setattr(tracer, name, lambda *_args, **_kwargs: None)

    def _uninstrument(self, **kwargs: Any) -> None:
        super()._uninstrument(**kwargs)
        tracer, state = self._silenced
        vars(tracer).clear()
        vars(tracer).update(state)
