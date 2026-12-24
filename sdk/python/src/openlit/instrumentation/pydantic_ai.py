"""Pydantic AI: agents, model calls and tools, through its own telemetry.

It already follows the GenAI conventions, so this turns it on and points it at
our provider and content setting. Its metrics have older names, so ours replace them.
"""

from contextlib import contextmanager
from typing import Any

from opentelemetry.metrics import NoOpMeterProvider

from openlit import _native
from openlit._integration import Integration, NativeCall

_SCOPE = "pydantic-ai"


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
                meter_provider=NoOpMeterProvider(),
                include_content=self.capture_content,
                include_binary_content=False,
                include_model_request_parameters=False,
                use_aggregated_usage_attribute_names=False,
                version=6,
            )
        )
        for module in ("capabilities.instrumentation", "models.instrumented"):
            self.wrap(f"pydantic_ai.{module}", "open_model_request_span", _model_call)
        _native.adopt(_SCOPE, self.handler)

    def _uninstrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from pydantic_ai import Agent

        super()._uninstrument(**kwargs)
        _native.release(_SCOPE)
        Agent.instrument_all(self._previous)


@contextmanager
def _model_call(wrapped, _instance, args, kwargs):
    """Keep the provider's client from recording a call the framework records."""
    with NativeCall().activate(), wrapped(*args, **kwargs) as result:
        yield result
