"""
OpenLIT OpenAI Agents Instrumentation
"""

import dataclasses
import json
import threading
from typing import Collection
import importlib.metadata

from opentelemetry import trace
from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.trace import SpanKind
from wrapt import wrap_function_wrapper

from openlit.__helpers import (
    handle_exception,
    format_system_instructions,
    _apply_custom_span_attributes,
)
from openlit._config import OpenlitConfig
from openlit.semcov import SemanticConvention
from openlit.instrumentation.openai_agents.processor import OpenLITTracingProcessor

_instruments = ("openai-agents >= 0.0.3",)


def _sdk_default_trace_include_sensitive_data():
    """Return the Agents SDK's global default for RunConfig.trace_include_sensitive_data
    (OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA). A per-run RunConfig override is not
    known when an Agent is constructed, so only the global default can be honoured here."""
    try:
        from agents import RunConfig

        for field in dataclasses.fields(RunConfig):
            if field.name == "trace_include_sensitive_data":
                if field.default_factory is not dataclasses.MISSING:
                    return bool(field.default_factory())
                if field.default is not dataclasses.MISSING:
                    return bool(field.default)
                return False
        return True
    except Exception:
        return False


class _AgentCreationRegistry:
    """Thread-safe registry mapping agent name -> SpanContext from create_agent spans.

    Used to provide span links from invoke_agent back to create_agent,
    matching the pattern used in CrewAI and LangGraph instrumentations.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._contexts: dict = {}

    def register(self, agent_name, span_context):
        """Store the span context for a given agent name."""
        with self._lock:
            self._contexts[agent_name] = span_context

    def get(self, agent_name):
        """Retrieve the span context for a given agent name, or ``None``."""
        with self._lock:
            return self._contexts.get(agent_name)


def _wrap_agent_init(
    tracer, environment, application_name, capture_message_content, registry
):
    """Return a wrapt wrapper for ``Agent.__init__`` that emits a
    ``create_agent`` span per agent construction."""

    def wrapper(wrapped, instance, args, kwargs):
        result = wrapped(*args, **kwargs)

        try:
            name = getattr(instance, "name", None) or "agent"
            span_name = f"create_agent {name}"

            with tracer.start_as_current_span(span_name, kind=SpanKind.CLIENT) as span:
                span.set_attribute(
                    SemanticConvention.GEN_AI_OPERATION,
                    SemanticConvention.GEN_AI_OPERATION_TYPE_CREATE_AGENT,
                )
                span.set_attribute(
                    SemanticConvention.GEN_AI_PROVIDER_NAME,
                    SemanticConvention.GEN_AI_SYSTEM_OPENAI,
                )
                span.set_attribute(SemanticConvention.GEN_AI_AGENT_NAME, str(name))
                span.set_attribute(
                    SemanticConvention.GEN_AI_AGENT_ID, str(id(instance))
                )

                model = getattr(instance, "model", None)
                if model:
                    span.set_attribute(
                        SemanticConvention.GEN_AI_REQUEST_MODEL, str(model)
                    )

                instructions = getattr(instance, "instructions", None)
                if (
                    instructions
                    and capture_message_content
                    and _sdk_default_trace_include_sensitive_data()
                ):
                    formatted = format_system_instructions(instructions)
                    if formatted:
                        span.set_attribute(
                            SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
                            formatted,
                        )

                tools = getattr(instance, "tools", None)
                if tools:
                    tool_defs = []
                    for t in tools[:20]:
                        t_name = getattr(t, "name", None) or getattr(
                            t, "__name__", str(t)
                        )
                        tool_defs.append({"type": "function", "name": str(t_name)})
                    span.set_attribute(
                        SemanticConvention.GEN_AI_TOOL_DEFINITIONS,
                        json.dumps(tool_defs),
                    )

                handoffs = getattr(instance, "handoffs", None)
                if handoffs:
                    handoff_names = []
                    for h in handoffs[:20]:
                        h_name = getattr(h, "name", None) or str(h)
                        handoff_names.append(str(h_name))
                    span.set_attribute(
                        "gen_ai.agent.handoffs", json.dumps(handoff_names)
                    )

                span.set_attribute(SemanticConvention.GEN_AI_ENVIRONMENT, environment)
                span.set_attribute(
                    SemanticConvention.GEN_AI_APPLICATION_NAME, application_name
                )

                _apply_custom_span_attributes(span)

                creation_ctx = span.get_span_context()
                instance._openlit_creation_context = creation_ctx
                registry.register(str(name), creation_ctx)
        except Exception as e:
            handle_exception(None, e)

        return result

    return wrapper


class OpenAIAgentsInstrumentor(BaseInstrumentor):
    """OpenLIT instrumentor for OpenAI Agents using native tracing system"""

    def instrumentation_dependencies(self) -> Collection[str]:
        return _instruments

    def _instrument(self, **kwargs):
        version = importlib.metadata.version("openai-agents")
        environment = kwargs.get("environment", "default")
        application_name = kwargs.get("application_name", "default")
        tracer = trace.get_tracer(__name__)
        pricing_info = kwargs.get("pricing_info", {})
        capture_message_content = kwargs.get("capture_message_content", False)
        metrics = OpenlitConfig.metrics_dict
        disable_metrics = kwargs.get("disable_metrics")

        # Shared registry: create_agent span contexts keyed by agent name
        agent_registry = _AgentCreationRegistry()

        # Wrap Agent.__init__ to emit create_agent spans
        try:
            wrap_function_wrapper(
                "agents",
                "Agent.__init__",
                _wrap_agent_init(
                    tracer,
                    environment,
                    application_name,
                    capture_message_content,
                    agent_registry,
                ),
            )
        except Exception:
            pass

        # Create our processor with OpenLIT enhancements
        processor = OpenLITTracingProcessor(
            tracer=tracer,
            version=version,
            environment=environment,
            application_name=application_name,
            pricing_info=pricing_info,
            capture_message_content=capture_message_content,
            metrics=metrics,
            disable_metrics=disable_metrics,
            agent_creation_registry=agent_registry,
        )

        self._processor = processor  # pylint: disable=attribute-defined-outside-init

        # Integrate with OpenAI Agents' native tracing system
        try:
            from agents import set_trace_processors

            set_trace_processors([processor])
        except ImportError:
            try:
                from agents import add_trace_processor

                add_trace_processor(processor)
            except ImportError:
                pass

    def _uninstrument(self, **kwargs):
        try:
            from opentelemetry.instrumentation.utils import unwrap

            unwrap("agents.Agent", "__init__")
        except ImportError:
            pass

        processor = getattr(self, "_processor", None)
        if processor is None:
            return
        self._processor = None  # pylint: disable=attribute-defined-outside-init
        try:
            from agents import set_trace_processors
            from agents.tracing import get_trace_provider

            # The SDK has no public remove call, so rebuild the list without
            # ours and keep the processors the application registered.
            current = get_trace_provider()._multi_processor._processors
            set_trace_processors([p for p in current if p is not processor])
        except (ImportError, AttributeError):
            pass
        # Ends the spans of runs still in flight so they get exported.
        processor.shutdown()
