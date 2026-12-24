"""Pydantic AI: agents, model calls and tools, through its own telemetry.

It already follows the GenAI conventions, so this turns it on and points it at
our providers and content setting. Only the duration metric is missing there.
"""

from contextlib import contextmanager
from timeit import default_timer
from typing import Any

from opentelemetry.semconv._incubating.attributes import gen_ai_attributes as GenAI
from opentelemetry.semconv.attributes.error_attributes import ERROR_TYPE
from opentelemetry.trace import get_current_span

from openlit._integration import DURATION_BUCKETS, Integration, NativeCall
from openlit._semconv import GEN_AI_CLIENT_INFERENCE_DURATION

_METRIC_ATTRIBUTES = (
    GenAI.GEN_AI_OPERATION_NAME,
    GenAI.GEN_AI_PROVIDER_NAME,
    GenAI.GEN_AI_REQUEST_MODEL,
    GenAI.GEN_AI_RESPONSE_MODEL,
    GenAI.GEN_AI_AGENT_NAME,
)


class PydanticAIInstrumentor(Integration):
    """Turns on Pydantic AI's telemetry for every agent."""

    name = "pydantic_ai"
    # Browser Use pins 2.66.
    requires = ("pydantic-ai-slim >= 2.66.0",)

    def _instrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from pydantic_ai import Agent
        from pydantic_ai.models.instrumented import InstrumentationSettings

        super()._instrument(**kwargs)
        self._previous = Agent._instrument_default
        # Agents that set `instrument` themselves keep their own choice.
        Agent.instrument_all(
            InstrumentationSettings(
                tracer_provider=kwargs.get("tracer_provider"),
                meter_provider=kwargs.get("meter_provider"),
                include_content=self.capture_content,
                include_binary_content=False,
                include_model_request_parameters=False,
                use_aggregated_usage_attribute_names=False,
                version=6,
            )
        )
        for module in ("capabilities.instrumentation", "models.instrumented"):
            self.wrap(
                f"pydantic_ai.{module}", "open_model_request_span", self._model_call
            )

    def _uninstrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from pydantic_ai import Agent

        super()._uninstrument(**kwargs)
        Agent.instrument_all(self._previous)

    @contextmanager
    def _model_call(self, wrapped, _instance, args, kwargs):
        """Time a model call, and keep the provider's client from recording it too."""
        started, error, attributes = default_timer(), None, {}
        try:
            with NativeCall().activate(), wrapped(*args, **kwargs) as result:
                span = get_current_span()
                try:
                    yield result
                finally:
                    attributes = getattr(span, "attributes", None) or {}
        except Exception as exception:
            error = type(exception).__qualname__
            raise
        finally:
            labels = {k: attributes[k] for k in _METRIC_ATTRIBUTES if k in attributes}
            if error:
                labels[ERROR_TYPE] = error
            self.histogram(
                GEN_AI_CLIENT_INFERENCE_DURATION,
                "Duration of model calls.",
                DURATION_BUCKETS,
            ).record(default_timer() - started, labels)
