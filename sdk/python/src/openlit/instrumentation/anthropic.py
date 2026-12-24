"""Anthropic: keeps its own spans from repeating what is already recorded.

From version 1.14 the client makes a span for each request, tokens included.
OpenTelemetry's instrumentation records the same call. What only the client
records, such as sessions and token counts, is left alone.
"""

from typing import Any

from opentelemetry.context import get_value
from opentelemetry.util.genai.invocation import CLIENT_INFERENCE_CONTEXT_KEY

from openlit._integration import Integration


class AnthropicSpansInstrumentor(Integration):
    """Drops the client's span inside a model call that has one."""

    name = "anthropic"
    requires = ("anthropic >= 0.51.0",)

    def _instrument(self, **kwargs: Any) -> None:
        super()._instrument(**kwargs)
        self.wrap("anthropic._base_client", "start_api_call_span", _start_span)


def _start_span(wrapped, _instance, args, kwargs):
    # The client's own answer for a request without a span.
    if get_value(CLIENT_INFERENCE_CONTEXT_KEY):
        return None
    return wrapped(*args, **kwargs)
