"""Microsoft Agent Framework: agents, model calls and tools, by its own telemetry.

It already follows the GenAI conventions, so this points it at our provider
and content setting, and keeps other integrations from recording the same calls.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from opentelemetry.context import attach, detach, set_value
from opentelemetry.metrics import NoOpMeterProvider
from opentelemetry.semconv._incubating.attributes import mcp_attributes as MCP
from opentelemetry.trace import Span
from opentelemetry.util.genai.invocation import (
    CLIENT_EMBEDDING_CONTEXT_KEY,
    EmbeddingData,
)

from openlit import _native
from openlit._integration import Integration, NativeCall
from openlit.instrumentation.mcp import BorrowedSpan, open_span

_MODULE = "agent_framework.observability"
_SCOPE = "agent_framework"


class AgentFrameworkInstrumentor(Integration):
    """Configures Agent Framework's telemetry."""

    name = "agent_framework"
    requires = ("agent-framework-core >= 1.29.0",)

    def _instrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from agent_framework import observability

        super()._instrument(**kwargs)
        settings = observability.OBSERVABILITY_SETTINGS
        self._previous = {
            name: getattr(settings, name)
            for name in ("enable_sensitive_data", "otel_semconv_stability_opt_in")
        }
        # Does nothing when the user called `disable_instrumentation`.
        observability.enable_instrumentation(enable_sensitive_data=self.capture_content)
        settings.otel_semconv_stability_opt_in = None  # The current conventions.

        if provider := kwargs.get("tracer_provider"):
            self.wrap(_MODULE, "get_tracer", _from(provider.get_tracer))
        # Its metrics have older names, so ours replace them.
        for module in (_MODULE, "agent_framework._tools"):
            self.wrap(module, "get_meter", _from(NoOpMeterProvider().get_meter))
        _native.adopt(_SCOPE, self.handler)
        self.wrap(_MODULE, "ChatTelemetryLayer.get_response", _model_call)
        self.wrap(_MODULE, "EmbeddingTelemetryLayer.get_embeddings", _embed)
        self.wrap("agent_framework._mcp", "create_mcp_client_span", _mcp_span)

    def _uninstrument(self, **kwargs: Any) -> None:
        # pylint: disable=import-outside-toplevel
        from agent_framework import observability

        super()._uninstrument(**kwargs)
        _native.release(_SCOPE)
        for name, value in self._previous.items():
            setattr(observability.OBSERVABILITY_SETTINGS, name, value)


def _from(factory: Any) -> Any:
    """Get a tracer or meter from our provider instead of the global one."""

    def wrapper(_wrapped, _instance, args, kwargs):
        return factory(*(args or (_SCOPE,)), **kwargs)

    return wrapper


def _enabled() -> bool:
    # pylint: disable=import-outside-toplevel
    from agent_framework.observability import OBSERVABILITY_SETTINGS

    return OBSERVABILITY_SETTINGS.ENABLED


def _model_call(wrapped, _instance, args, kwargs):
    """Keep the provider's client from recording a call the framework records."""
    if not _enabled():
        return wrapped(*args, **kwargs)
    result = wrapped(*args, **kwargs)
    if hasattr(result, "with_pull_context_manager"):
        return result.with_pull_context_manager(lambda: NativeCall().activate())

    async def run():
        with NativeCall().activate():
            return await result

    return run()


async def _embed(wrapped, _instance, args, kwargs):
    """Do the same for embeddings."""
    if not _enabled():
        return await wrapped(*args, **kwargs)
    token = attach(set_value(CLIENT_EMBEDDING_CONTEXT_KEY, EmbeddingData()))
    try:
        return await wrapped(*args, **kwargs)
    finally:
        detach(token)


@contextmanager
def _mcp_span(wrapped, _instance, args, kwargs) -> Iterator[Span]:
    """Describe an MCP tool call on the tool span the framework already opened."""

    def describe(method_name, target=None, attributes=None, **_options):
        if method_name == "tools/call" and (outer := open_span(method_name, target)):
            for key, value in (attributes or {}).items():
                if key not in outer.attributes:
                    outer.set_attribute(key, value)
            outer.set_attribute(MCP.MCP_METHOD_NAME, method_name)
            return BorrowedSpan(outer)
        return None

    if span := describe(*args, **kwargs):
        yield span
        return
    with wrapped(*args, **kwargs) as span:
        yield span
