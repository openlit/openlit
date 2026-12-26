"""Frameworks that record themselves: what their telemetry leaves out.

Recording them again would only repeat what they do. Their spans get the form and the
names the conventions have now, and the metrics are recorded from the spans, as those
frameworks have none or old ones. The integration of each says that it is one, by the
name it records under.
"""

import json
from collections.abc import Mapping
from typing import Any

from opentelemetry.context import Context
from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.semconv.attributes.error_attributes import ERROR_TYPE
from opentelemetry.semconv.attributes.server_attributes import (
    SERVER_ADDRESS,
    SERVER_PORT,
)
from opentelemetry.trace import SpanKind, StatusCode, get_current_span
from opentelemetry.util.genai.handler import TelemetryHandler

from openlit._chat import finish_reason, server
from openlit._semconv import (
    GEN_AI_AGENT_INVOCATION_ROOT,
    GEN_AI_RESPONSE_SERVICE_TIER,
    GEN_AI_TOKEN_MODALITY,
    GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
    MODEL_CALLS,
)
from openlit._upstream import drop, instruments_of, make_client

_Operation = GenAI.GenAiOperationNameValues
_AGENTS = {_Operation.INVOKE_AGENT.value, "invoke_workflow"}
_TOOL = _Operation.EXECUTE_TOOL.value
_EMBEDDINGS = _Operation.EMBEDDINGS.value
_CALL = (
    GenAI.GEN_AI_OPERATION_NAME,
    GenAI.GEN_AI_PROVIDER_NAME,
    GenAI.GEN_AI_REQUEST_MODEL,
    GenAI.GEN_AI_RESPONSE_MODEL,
    GEN_AI_RESPONSE_SERVICE_TIER,
    GenAI.GEN_AI_AGENT_NAME,
    SERVER_ADDRESS,
    SERVER_PORT,
    ERROR_TYPE,
)
_NAMES = (GenAI.GEN_AI_OPERATION_NAME, GenAI.GEN_AI_AGENT_NAME)
_AGENT = (
    *_NAMES,
    GenAI.GEN_AI_REQUEST_MODEL,
    GEN_AI_AGENT_INVOCATION_ROOT,
    ERROR_TYPE,
)
_TOOLS = (
    GenAI.GEN_AI_TOOL_NAME,
    GenAI.GEN_AI_TOOL_TYPE,
    GenAI.GEN_AI_AGENT_NAME,
    ERROR_TYPE,
)
# What says once more what other attributes say, or a metric does.
_REPEATED = (
    "agent_framework.function.invocation.duration",
    "agent_name",
    "gen_ai.system",
    "gen_ai.usage.details.",
    "logfire.",
    "model_name",
    "operation.cost",
    "pydantic_ai.all_messages",
)

_instruments: dict[str, Any] = {}


def adopt(scope: str, handler: TelemetryHandler) -> None:
    """Complete the spans of a framework that records under this name."""
    _instruments[scope] = instruments_of(handler)


def release(scope: str) -> None:
    """Leave them as they are again."""
    _instruments.pop(scope, None)


class _Work:
    """A framework's span, what it is part of, and what it called."""

    def __init__(self, span: Any, outer: "_Work | None") -> None:
        self.span = span
        self.outer = outer
        self.model_calls = 0
        self.tool_calls = 0

    def agent(self) -> "_Work | None":
        """Find the agent this is done for."""
        work = self.outer
        while work and _operation(work.span) not in _AGENTS:
            work = work.outer
        return work


def _operation(span: Any) -> Any:
    return span.attributes.get(GenAI.GEN_AI_OPERATION_NAME)


def begin(span: Any, context: Context | None) -> None:
    """Remember what a new span is part of."""
    if _instruments and span.instrumentation_scope.name in _instruments:
        outer = getattr(get_current_span(context), "_openlit_work", None)
        span._openlit_work = _Work(span, outer)


def complete(span: Any) -> None:
    """Give an ending span the form the conventions have for it."""
    if (work := getattr(span, "_openlit_work", None)) is None:
        return
    drop(span, _REPEATED)
    attributes, operation, agent = span.attributes, _operation(span), work.agent()
    reasons = attributes.get(GenAI.GEN_AI_RESPONSE_FINISH_REASONS)
    if reasons:
        reasons = json.loads(reasons) if isinstance(reasons, str) else reasons
        named = [finish_reason(reason) or "error" for reason in reasons]
        span.set_attribute(GenAI.GEN_AI_RESPONSE_FINISH_REASONS, named)
    if "://" in str(address := attributes.get(SERVER_ADDRESS)):
        parsed = server(address)
        span.set_attribute(SERVER_ADDRESS, parsed.get("server_address", ""))
        span.set_attribute(SERVER_PORT, parsed.get("server_port", 0))
    is_call = operation in MODEL_CALLS or operation == _EMBEDDINGS
    if is_call and span.kind is SpanKind.INTERNAL and SERVER_ADDRESS in attributes:
        make_client(span)
    if operation in _AGENTS and agent is None:
        span.set_attribute(GEN_AI_AGENT_INVOCATION_ROOT, True)
    if operation == _TOOL and (name := _agent_name(agent)):
        span.set_attribute(GenAI.GEN_AI_AGENT_NAME, name)
    if span.status.status_code is StatusCode.ERROR and ERROR_TYPE not in attributes:
        raised = [e.attributes.get("exception.type") for e in span.events]
        span.set_attribute(ERROR_TYPE, next(filter(None, raised), "_OTHER"))


def measure(span: Any) -> None:
    """Record the metrics of an ending span."""
    instruments = _instruments.get(span.instrumentation_scope.name)
    if (work := getattr(span, "_openlit_work", None)) is None or instruments is None:
        return
    attributes, operation, agent = span.attributes, _operation(span), work.agent()
    seconds = (span.end_time - span.start_time) / 1e9
    labels = _pick(attributes, _CALL)
    if name := _agent_name(agent):
        labels.setdefault(GenAI.GEN_AI_AGENT_NAME, name)
    if operation in MODEL_CALLS:
        if agent:
            agent.model_calls += 1
        instruments.inference_duration.record(seconds, labels)
        _count_tokens(instruments, attributes, labels)
    elif operation == _EMBEDDINGS:
        tokens = attributes.get(GenAI.GEN_AI_USAGE_INPUT_TOKENS) or 0
        instruments.embeddings_duration.record(seconds, labels)
        instruments.embeddings_input_tokens.record(tokens, labels)
    elif operation == _TOOL:
        if agent:
            agent.tool_calls += 1
        instruments.execute_tool_duration.record(seconds, _pick(attributes, _TOOLS))
    elif operation in _AGENTS:
        names = _pick(attributes, _NAMES)
        instruments.invoke_agent_duration.record(seconds, _pick(attributes, _AGENT))
        instruments.invoke_agent_inference_calls.record(work.model_calls, names)
        instruments.invoke_agent_tool_calls.record(work.tool_calls, names)


def _agent_name(agent: _Work | None) -> Any:
    return agent and agent.span.attributes.get(GenAI.GEN_AI_AGENT_NAME)


def _pick(attributes: Mapping, names: tuple[str, ...]) -> dict[str, Any]:
    return {name: attributes[name] for name in names if name in attributes}


def _count_tokens(instruments: Any, attributes: Mapping, labels: dict) -> None:
    get = attributes.get
    given, answered = (
        get(GenAI.GEN_AI_USAGE_INPUT_TOKENS) or 0,
        get(GenAI.GEN_AI_USAGE_OUTPUT_TOKENS) or 0,
    )
    instruments.inference_input_tokens.record(given, labels)
    instruments.inference_output_tokens.record(answered, labels)
    modality = {**labels, GEN_AI_TOKEN_MODALITY: "unknown"}
    cached = get(GenAI.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS)
    written = get(GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS)
    thought = get(GenAI.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS)
    for counter, tokens, dimensions in (
        (instruments.inference_usage_input_tokens, given, modality),
        (instruments.inference_usage_output_tokens, answered, modality),
        (instruments.inference_usage_cache_read_input_tokens, cached, modality),
        (instruments.inference_usage_cache_write_input_tokens, written, modality),
        (instruments.inference_usage_reasoning_output_tokens, thought, labels),
    ):
        if tokens:
            counter.add(tokens, dimensions)
