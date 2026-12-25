"""Initializer of Auto Instrumentation of Anthropic Functions"""

from typing import Collection
import importlib.metadata
import os
import threading
from opentelemetry import trace, _logs
from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.instrumentation.utils import unwrap
from wrapt import wrap_function_wrapper

from openlit._config import OpenlitConfig
from openlit.instrumentation.anthropic.anthropic import messages, messages_stream
from openlit.instrumentation.anthropic.async_anthropic import (
    async_messages,
    async_messages_stream,
)

_instruments = ("anthropic >= 0.21.0",)

_NATIVE_TRACING_ENV = "ANTHROPIC_OPEN_TELEMETRY"
_NATIVE_TRACING_SINCE = (1, 14)
_native_tracing_lock = threading.Lock()
_native_tracing_users = 0
_native_tracing_previous = None


def _disable_native_anthropic_tracing(version):
    """Turn off the Anthropic SDK's own OTel spans unless the app chose.

    anthropic>=1.14 emits a ``com.anthropic.sdk.python`` span by default; it
    duplicates OpenLIT's chat span and double-counts usage. Returns True when
    this call acquired the shared disable, so uninstrument can release it.
    Clients built before this call keep their already-resolved setting.
    """
    global _native_tracing_users, _native_tracing_previous  # pylint: disable=global-statement

    try:
        major, minor = (int(part) for part in version.split(".")[:2])
    except (AttributeError, TypeError, ValueError):
        return False
    if (major, minor) < _NATIVE_TRACING_SINCE:
        return False
    with _native_tracing_lock:
        if _native_tracing_users == 0:
            if os.environ.get(_NATIVE_TRACING_ENV) is not None:
                return False
            _native_tracing_previous = os.environ.get(_NATIVE_TRACING_ENV)
            os.environ[_NATIVE_TRACING_ENV] = "false"
        _native_tracing_users += 1
        return True


def _restore_native_anthropic_tracing(owned):
    """Release one OpenLIT disable, restoring the app's setting on the last."""
    global _native_tracing_users  # pylint: disable=global-statement

    if not owned:
        return
    with _native_tracing_lock:
        _native_tracing_users = max(0, _native_tracing_users - 1)
        if _native_tracing_users == 0 and os.environ.get(_NATIVE_TRACING_ENV) == "false":
            if _native_tracing_previous is None:
                os.environ.pop(_NATIVE_TRACING_ENV, None)
            else:
                os.environ[_NATIVE_TRACING_ENV] = _native_tracing_previous


class AnthropicInstrumentor(BaseInstrumentor):
    """
    An instrumentor for Anthropic's client library.
    """

    def instrumentation_dependencies(self) -> Collection[str]:
        return _instruments

    def _instrument(self, **kwargs):
        version = importlib.metadata.version("anthropic")
        self._native_tracing_disabled = False  # pylint: disable=attribute-defined-outside-init
        environment = kwargs.get("environment", "default")
        application_name = kwargs.get("application_name", "default")
        tracer = trace.get_tracer(__name__)
        pricing_info = kwargs.get("pricing_info", {})
        capture_message_content = kwargs.get("capture_message_content", False)
        metrics = OpenlitConfig.metrics_dict
        disable_metrics = kwargs.get("disable_metrics")
        event_provider = _logs.get_logger_provider().get_logger(__name__)

        # sync
        wrap_function_wrapper(
            "anthropic.resources.messages",
            "Messages.create",
            messages(
                version,
                environment,
                application_name,
                tracer,
                pricing_info,
                capture_message_content,
                metrics,
                disable_metrics,
                event_provider,
            ),
        )

        # sync stream
        wrap_function_wrapper(
            "anthropic.resources.messages",
            "Messages.stream",
            messages_stream(
                version,
                environment,
                application_name,
                tracer,
                pricing_info,
                capture_message_content,
                metrics,
                disable_metrics,
                event_provider,
            ),
        )

        # async
        wrap_function_wrapper(
            "anthropic.resources.messages",
            "AsyncMessages.create",
            async_messages(
                version,
                environment,
                application_name,
                tracer,
                pricing_info,
                capture_message_content,
                metrics,
                disable_metrics,
                event_provider,
            ),
        )

        # async stream
        wrap_function_wrapper(
            "anthropic.resources.messages",
            "AsyncMessages.stream",
            async_messages_stream(
                version,
                environment,
                application_name,
                tracer,
                pricing_info,
                capture_message_content,
                metrics,
                disable_metrics,
                event_provider,
            ),
        )

        # Disable the SDK's duplicate native spans only after every OpenLIT
        # wrapper is installed, so a failed setup cannot leave tracing off.
        self._native_tracing_disabled = _disable_native_anthropic_tracing(  # pylint: disable=attribute-defined-outside-init
            version
        )

    def _uninstrument(self, **kwargs):
        _restore_native_anthropic_tracing(
            getattr(self, "_native_tracing_disabled", False)
        )
        self._native_tracing_disabled = False  # pylint: disable=attribute-defined-outside-init
        for class_name in ("Messages", "AsyncMessages"):
            for method in ("create", "stream"):
                unwrap(f"anthropic.resources.messages.{class_name}", method)
