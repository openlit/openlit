"""Telemetry shared by Gnani's speech and chat transports."""

import json
import logging
from contextlib import contextmanager
from math import isfinite
from time import monotonic
from urllib.parse import urlsplit

from opentelemetry import _logs, context, trace
from opentelemetry.trace import SpanKind, Status, StatusCode

from openlit.__helpers import (
    create_metrics_attributes,
    otel_event,
    set_span_cost,
    truncate_content,
)
from openlit._config import OpenlitConfig as Config
from openlit.semcov import SemanticConvention as S
from openlit.__helpers import _apply_custom_span_attributes

_LOG = logging.getLogger(__name__)


class GnaniSpan:
    """One public request or realtime session. Never retain audio or request headers."""

    def __init__(
        self, tracer, version, operation, model, transport, address, *, settings
    ):
        endpoint = urlsplit(address or "https://api.vachana.ai")
        self.capture = settings.get(
            "capture_message_content", Config.capture_message_content
        )
        self.pricing = settings.get("pricing_info", Config.pricing_info)
        self.events = not settings.get("disable_events", Config.disable_events)
        self.metrics = (
            {}
            if settings.get("disable_metrics", Config.disable_metrics)
            else Config.metrics_dict
        )
        self.started = monotonic()
        self.first_chunk = None
        self.ended = False
        self.model = model
        self.operation = operation
        self.attrs = {
            S.GEN_AI_PROVIDER_NAME: "gnani",
            S.GEN_AI_OPERATION: operation,
            S.SERVER_ADDRESS: endpoint.hostname or "api.vachana.ai",
            S.SERVER_PORT: endpoint.port
            or (80 if endpoint.scheme in ("http", "ws") else 443),
            "gen_ai.request.is_stream": transport in ("websocket", "sse"),
            S.GEN_AI_SDK_VERSION: version,
            "gnani.transport": transport,
            "telemetry.sdk.name": "openlit",
            "service.name": settings.get("application_name", Config.application_name),
            "deployment.environment": settings.get("environment", Config.environment),
        }
        if model:
            self.attrs[S.GEN_AI_REQUEST_MODEL] = model
        self.span = tracer.start_span(
            " ".join(filter(None, (operation, model))),
            kind=SpanKind.CLIENT,
            attributes=self.attrs,
        )
        _apply_custom_span_attributes(self.span)

    @contextmanager
    def active(self):
        """Provider exceptions may contain headers, URLs or request bodies."""
        token = context.attach(trace.set_span_in_context(self.span))
        try:
            yield
        finally:
            context.detach(token)

    def put(self, key, value):
        """Add a known response or request attribute."""
        if value is not None:
            self.attrs[key] = value

    def text(self, key, role, value):
        """Capture a bounded text part only when enabled."""
        if self.capture and isinstance(value, str) and value:
            self.put(
                key,
                json.dumps(
                    [
                        {
                            "role": role,
                            "parts": [
                                {"type": "text", "content": truncate_content(value)}
                            ],
                        }
                    ],
                    ensure_ascii=False,
                ),
            )

    def chunk(self):
        """Mark the first observed output chunk."""
        if self.first_chunk is None:
            self.first_chunk = monotonic() - self.started

    def audio_cost(self, units):
        """Price observed units using an explicitly configured USD rate."""
        rate = (self.pricing or {}).get("audio", {}).get(self.model)
        if (
            isinstance(rate, (int, float))
            and isfinite(rate)
            and rate >= 0
            and units is not None
        ):
            return rate * units
        return None

    def finish(self, error=None, cost=None):
        """Export once on completion, error or early close."""
        if self.ended:
            return
        self.ended = True
        try:
            error_type = type(error).__name__ if error is not None else None
            if error_type:
                self.put(S.ERROR_TYPE, error_type)
                self.span.set_status(Status(StatusCode.ERROR))
            if cost is not None and not error_type:
                set_span_cost(self.span, cost)
            self.span.set_attributes(self.attrs)
            if self.events:
                with self.active():
                    _logs.get_logger(__name__).emit(
                        otel_event(
                            S.GEN_AI_CLIENT_INFERENCE_OPERATION_DETAILS, self.attrs, ""
                        )
                    )
            metrics = self.metrics
            if metrics:
                attrs = create_metrics_attributes(
                    operation=self.operation,
                    system="gnani",
                    server_address=self.attrs[S.SERVER_ADDRESS],
                    server_port=self.attrs[S.SERVER_PORT],
                    request_model=self.model,
                    response_model=self.attrs.get(S.GEN_AI_RESPONSE_MODEL),
                    service_name=self.attrs["service.name"],
                    deployment_environment=self.attrs["deployment.environment"],
                    error_type=error_type,
                )
                histogram = metrics.get("genai_client_usage_tokens")
                if histogram is not None:
                    for key, kind in (
                        (S.GEN_AI_USAGE_INPUT_TOKENS, "input"),
                        (S.GEN_AI_USAGE_OUTPUT_TOKENS, "output"),
                    ):
                        if key in self.attrs:
                            histogram.record(
                                self.attrs[key], {**attrs, S.GEN_AI_TOKEN_TYPE: kind}
                            )
                for key, value in (
                    ("genai_client_operation_duration", monotonic() - self.started),
                    ("genai_client_time_to_first_chunk", self.first_chunk),
                    ("genai_cost", cost if not error_type else None),
                ):
                    if value is not None and key in metrics:
                        metrics[key].record(value, attrs)
        except Exception:  # Exporter failures must not alter the provider result.
            _LOG.debug("Could not record Gnani telemetry", exc_info=False)
        finally:
            self.span.end()
