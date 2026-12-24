"""The one place OpenLIT adds to spans, whichever instrumentation made them."""

import logging
from collections.abc import Mapping, Sequence
from typing import Any

from opentelemetry.context import Context
from opentelemetry.metrics import Histogram
from opentelemetry.sdk.logs import LogRecordProcessor, ReadWriteLogRecord
from opentelemetry.sdk.trace import Span, SpanProcessor
from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.trace import StatusCode
from opentelemetry.util.genai.completion_hook import (
    CompletionHook,
    load_completion_hook,
)

from openlit import _native
from openlit._context import scoped_attributes
from openlit._pricing import Pricing
from openlit._redact import Redactor
from openlit._semconv import (
    GEN_AI_MEMORY_QUERY_TEXT,
    GEN_AI_MEMORY_RECORDS,
    GEN_AI_RESPONSE_CACHED,
    GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
    GEN_AI_USAGE_COST,
    GEN_AI_USAGE_COST_CURRENCY,
    MODEL_CALLS,
    OPENLIT_AGENT_VERSION_HASH,
    OPENLIT_FUNCTION_ARGS,
    OPENLIT_FUNCTION_KWARGS,
    OPENLIT_FUNCTION_RESULT,
    OPENLIT_USAGE_ESTIMATED,
)
from openlit._tokens import estimate
from openlit._upstream import (
    active_agent,
    redact_events,
    redact_status,
    unset_success,
)
from openlit._versioning import agent_version_hash

logger = logging.getLogger(__name__)

_Operation = GenAI.GenAiOperationNameValues

_EMBEDDINGS = _Operation.EMBEDDINGS.value
_VERSIONED = MODEL_CALLS | {_Operation.INVOKE_AGENT.value}
_METRIC_ATTRIBUTES = (
    GenAI.GEN_AI_OPERATION_NAME,
    GenAI.GEN_AI_PROVIDER_NAME,
    GenAI.GEN_AI_REQUEST_MODEL,
    GenAI.GEN_AI_RESPONSE_MODEL,
    GenAI.GEN_AI_AGENT_NAME,
    OPENLIT_USAGE_ESTIMATED,
)
# Its agent has the totals, which count much that its calls do not show.
_COUNTED_BY_AGENT = "openlit.instrumentation.claude_agent_sdk"
_CONTENT = (
    GenAI.GEN_AI_INPUT_MESSAGES,
    GenAI.GEN_AI_OUTPUT_MESSAGES,
    GenAI.GEN_AI_SYSTEM_INSTRUCTIONS,
    GenAI.GEN_AI_TOOL_CALL_ARGUMENTS,
    GenAI.GEN_AI_TOOL_CALL_RESULT,
    GenAI.GEN_AI_RETRIEVAL_QUERY_TEXT,
    GenAI.GEN_AI_RETRIEVAL_DOCUMENTS,
    GEN_AI_MEMORY_QUERY_TEXT,
    GEN_AI_MEMORY_RECORDS,
    OPENLIT_FUNCTION_ARGS,
    OPENLIT_FUNCTION_KWARGS,
    OPENLIT_FUNCTION_RESULT,
)


class OpenLITSpanProcessor(SpanProcessor):
    """Adds custom attributes when a span starts, and cost and version as it ends."""

    def __init__(
        self,
        pricing: Pricing,
        custom_attributes: Mapping[str, Any] | None = None,
        cost_histogram: Histogram | None = None,
        max_content_length: int | None = None,
        redactor: Redactor | None = None,
        estimates: bool = True,
    ) -> None:
        self._pricing = pricing
        self._estimates = estimates
        self._redactor = redactor
        self._cost_histogram = cost_histogram
        self._max_content_length = max_content_length
        self.custom_attributes = dict(custom_attributes or {})

    def on_start(self, span: Span, parent_context: Context | None = None) -> None:
        if self.custom_attributes:
            span.set_attributes(self.custom_attributes)
        if scoped := scoped_attributes(parent_context):
            span.set_attributes(scoped)  # type: ignore[arg-type]
        _native.begin(span, parent_context)
        # For the cost metric: conventions keep it off the model call's span.
        if self._cost_histogram is not None and (name := active_agent(parent_context)):
            span._openlit_agent = name  # type: ignore[attr-defined]

    # The SDK's hook for changing a span as it ends. It runs before any exporter
    # sees the span, whatever order the processors were added in.
    def _on_ending(self, span: Span) -> None:
        attributes = span.attributes or {}
        operation = attributes.get(GenAI.GEN_AI_OPERATION_NAME)
        if operation is not None:
            self._enrich(span, attributes, operation)
        # After the fingerprint, which has to see the prompt as it was sent.
        if self._redactor is not None:
            self._redact(span, self._redactor)
        # Last, or it could cut a secret short and hide it from the redaction.
        if self._max_content_length:
            self._truncate_content(span, attributes, self._max_content_length)

    def _enrich(self, span: Span, attributes: Mapping, operation: str) -> None:
        try:
            unset_success(span)
            _native.complete(span)
            if operation in _VERSIONED:
                add_version_hash(span)
            if operation in MODEL_CALLS:
                _complete_finish_reasons(span, attributes)
            # The conventions want no estimates in the token metrics.
            _native.measure(span)
            if self._estimates and operation in MODEL_CALLS:
                add_token_estimates(
                    span,
                    attributes.get(GenAI.GEN_AI_INPUT_MESSAGES),
                    attributes.get(GenAI.GEN_AI_OUTPUT_MESSAGES),
                    attributes.get(GenAI.GEN_AI_SYSTEM_INSTRUCTIONS),
                    attributes.get(GenAI.GEN_AI_TOOL_DEFINITIONS),
                )
            # An agent only has a cost of its own when its runtime reported one
            # because the calls beneath it cannot be priced.
            if (
                operation in MODEL_CALLS
                or operation == _EMBEDDINGS
                or GEN_AI_USAGE_COST in attributes
            ):
                self._add_cost(span, attributes, operation)
            result = attributes.get(GenAI.GEN_AI_TOOL_CALL_RESULT)
            if result is not None and not _is_tool_result(result):
                span.set_attribute(GenAI.GEN_AI_TOOL_CALL_RESULT, {"value": result})
        except Exception:  # pylint: disable=broad-except
            logger.debug("Could not enrich span %s", span.name, exc_info=True)

    @staticmethod
    def _redact(span: Span, redactor: Redactor) -> None:
        try:
            span.set_attributes(redactor.attributes(span.attributes or {}))
            redact_events(span, redactor)
            redact_status(span, redactor)
        except Exception:  # pylint: disable=broad-except
            # What could not be checked must not be recorded.
            logger.warning("Could not redact span %s; dropping its content", span.name)
            for key in _CONTENT:
                if key in (span.attributes or {}):
                    span.set_attribute(key, "[REDACTED]")

    def _add_cost(self, span: Span, attributes: Mapping, operation: str) -> None:
        # Integrations price what tokens cannot: images, speech and video.
        cost = attributes.get(GEN_AI_USAGE_COST)
        if cost is None:
            cost = self._price(span, attributes, operation)
            if cost is None:
                return
            span.set_attribute(GEN_AI_USAGE_COST, cost)
        span.set_attribute(GEN_AI_USAGE_COST_CURRENCY, "USD")
        if self._cost_histogram is not None:
            labels = {k: attributes[k] for k in _METRIC_ATTRIBUTES if k in attributes}
            if name := getattr(span, "_openlit_agent", None):
                labels.setdefault(GenAI.GEN_AI_AGENT_NAME, name)
            self._cost_histogram.record(cost, labels)

    def _price(self, span: Span, attributes: Mapping, operation: str) -> float | None:
        get = attributes.get
        input_tokens = get(GenAI.GEN_AI_USAGE_INPUT_TOKENS)
        output_tokens = get(GenAI.GEN_AI_USAGE_OUTPUT_TOKENS)
        if input_tokens is None and output_tokens is None:
            return None
        models = (get(GenAI.GEN_AI_REQUEST_MODEL), get(GenAI.GEN_AI_RESPONSE_MODEL))
        if operation == _EMBEDDINGS:
            return self._pricing.embedding(*models, input_tokens=input_tokens or 0)
        return self._pricing.chat(
            *models,
            input_tokens=input_tokens or 0,
            output_tokens=output_tokens or 0,
            cache_read_tokens=get(GenAI.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS) or 0,
            cache_write_tokens=get(GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS)
            or get(GenAI.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS)
            or 0,
            hour_cache_write_tokens=getattr(span, "_openlit_hour_cache_write", 0),
        )

    @staticmethod
    def _truncate_content(span: Span, attributes: Mapping, limit: int) -> None:
        for key in _CONTENT:
            if (value := attributes.get(key)) is not None:
                span.set_attribute(key, _truncate(value, limit))


def _complete_finish_reasons(span: Span, attributes: Mapping) -> None:
    """Say why each answer ended, on the answer as well."""
    reasons = attributes.get(GenAI.GEN_AI_RESPONSE_FINISH_REASONS)
    if not reasons:
        if span.status.status_code is StatusCode.ERROR:
            span.set_attribute(GenAI.GEN_AI_RESPONSE_FINISH_REASONS, ["error"])
        return
    messages = attributes.get(GenAI.GEN_AI_OUTPUT_MESSAGES)
    if not isinstance(messages, Sequence) or isinstance(messages, str):
        return
    if len(messages) != len(reasons) or all("finish_reason" in m for m in messages):
        return
    complete = [
        {"finish_reason": reason, **message}
        for message, reason in zip(messages, reasons, strict=True)
    ]
    span.set_attribute(GenAI.GEN_AI_OUTPUT_MESSAGES, complete)


def _is_tool_result(value: Any) -> bool:
    """Tell the object the conventions ask for from what a tool returned."""
    return (
        isinstance(value, Mapping)
        and bool(value)
        and value.keys() <= {"value", "parts"}
    )


def _truncate(value: Any, limit: int) -> Any:
    """Shorten the text inside a message without breaking its structure."""
    if isinstance(value, str):
        return value if len(value) <= limit else f"{value[:limit]}..."
    if isinstance(value, Mapping):
        return {key: _truncate(item, limit) for key, item in value.items()}
    if isinstance(value, Sequence) and not isinstance(value, bytes):
        return [_truncate(item, limit) for item in value]
    return value


def add_version_hash(
    span: Any, system_instructions: Any = None, tool_definitions: Any = None
) -> None:
    """Record the fingerprint of the agent definition behind a call."""
    get = span.attributes.get
    if get(OPENLIT_AGENT_VERSION_HASH) is not None:
        return
    instructions = (
        system_instructions
        or get(GenAI.GEN_AI_SYSTEM_INSTRUCTIONS)
        or _system_messages(get(GenAI.GEN_AI_INPUT_MESSAGES))
    )
    tools = tool_definitions or get(GenAI.GEN_AI_TOOL_DEFINITIONS)
    model = get(GenAI.GEN_AI_REQUEST_MODEL)
    # Agents nothing is known about would all seem to be the same one.
    if not (instructions or tools or model):
        return
    span.set_attribute(
        OPENLIT_AGENT_VERSION_HASH,
        agent_version_hash(
            system_instructions=instructions,
            tool_definitions=tools,
            model=model,
            provider=get(GenAI.GEN_AI_PROVIDER_NAME),
            temperature=get(GenAI.GEN_AI_REQUEST_TEMPERATURE),
            top_p=get(GenAI.GEN_AI_REQUEST_TOP_P),
            max_tokens=get(GenAI.GEN_AI_REQUEST_MAX_TOKENS),
        ),
    )


def add_token_estimates(
    span: Any, given: Any, said: Any, instructions: Any, tools: Any
) -> None:
    """Fill in token counts the provider did not give."""
    counts = (GenAI.GEN_AI_USAGE_INPUT_TOKENS, GenAI.GEN_AI_USAGE_OUTPUT_TOKENS)
    get = span.attributes.get
    missing = [name for name in counts if get(name) is None]
    if (
        not missing
        or GEN_AI_USAGE_COST in span.attributes
        or get(GEN_AI_RESPONSE_CACHED)
        or span.instrumentation_scope.name == _COUNTED_BY_AGENT
    ):
        return
    model = get(GenAI.GEN_AI_REQUEST_MODEL) or get(GenAI.GEN_AI_RESPONSE_MODEL)
    if tokens := estimate(model, given, said, instructions, tools):
        known = dict(zip(counts, tokens, strict=True))
        span.set_attributes({name: known[name] for name in missing})
        span.set_attribute(OPENLIT_USAGE_ESTIMATED, True)


def _system_messages(messages: Any) -> list[Any]:
    """Find instructions sent as part of the chat history."""
    if not isinstance(messages, Sequence) or isinstance(messages, str):
        return []
    return [
        part
        for message in messages
        if message.get("role") in ("system", "developer")
        for part in message.get("parts") or ()
    ]


class ContentHook(CompletionHook):
    """Stands in front of the hook the app chose, which gets prompts and responses.

    With content capture off the span holds no prompt, so the fingerprint and
    missing token counts have to be taken from the call. Only those are kept.
    """

    def __init__(
        self, redactor: Redactor | None = None, estimates: bool = True
    ) -> None:
        self._redactor = redactor
        self._estimates = estimates
        self._next = load_completion_hook()

    def on_completion(self, **kwargs: Any) -> None:
        span = kwargs.get("span")
        operation = (getattr(span, "attributes", None) or {}).get(
            GenAI.GEN_AI_OPERATION_NAME
        )
        if operation in _VERSIONED:
            instructions = kwargs.get("system_instruction")
            messages = kwargs.get("inputs")
            add_version_hash(
                span,
                instructions or _system_messages(messages),
                kwargs.get("tool_definitions"),
            )
        if self._estimates and operation in MODEL_CALLS:
            names = ("inputs", "outputs", "system_instruction", "tool_definitions")
            add_token_estimates(span, *map(kwargs.get, names))
        if self._redactor is not None:
            for key in ("inputs", "outputs", "system_instruction"):
                if key in kwargs:
                    kwargs[key] = self._redactor.value(kwargs[key])
        self._next.on_completion(**kwargs)


class OpenLITLogProcessor(LogRecordProcessor):
    """Adds custom attributes to GenAI events, and redacts them."""

    def __init__(
        self,
        custom_attributes: Mapping[str, Any] | None = None,
        redactor: Redactor | None = None,
    ) -> None:
        self._custom_attributes = dict(custom_attributes or {})
        self._redactor = redactor

    def on_emit(self, log_record: ReadWriteLogRecord) -> None:
        record = log_record.log_record
        if not (record.event_name or "").startswith("gen_ai."):
            return
        extra = {**self._custom_attributes, **scoped_attributes(record.context)}
        if extra:
            record.attributes = {**extra, **(record.attributes or {})}
        if self._redactor is not None:
            attributes = record.attributes or {}
            record.attributes = {**attributes, **self._redactor.attributes(attributes)}
            record.body = self._redactor.value(record.body)

    # The base class spells these arguments differently from one release to another.
    def shutdown(self, *_: Any, **__: Any) -> None:  # pylint: disable=arguments-differ
        """Nothing to release."""

    def force_flush(self, timeout_millis: float = 30000) -> bool:
        """Nothing is buffered."""
        return True
