"""OpenLIT: OpenTelemetry instrumentation for LLMs, agents and vector databases."""

import logging
import os
from collections.abc import Mapping
from typing import Any

from opentelemetry.logs import NoOpLoggerProvider
from opentelemetry.metrics import NoOpMeterProvider
from opentelemetry.util.genai.types import ContentCapturingMode

from openlit import _providers, _registry, _trace, _upstream
from openlit._context import agent_version, attributes, session
from openlit._pricing import pricing
from openlit._processor import (
    ContentHook,
    OpenLITLogProcessor,
    OpenLITSpanProcessor,
)
from openlit._redact import Redactor
from openlit._semconv import GEN_AI_USAGE_COST
from openlit._trace import TracedSpan, start_trace, trace
from openlit.cli.config import build_config_from_environment, positive_whole

__all__ = [
    "TracedSpan",
    "agent_version",
    "attributes",
    "init",
    "session",
    "start_trace",
    "trace",
]

logger = logging.getLogger(__name__)

_COST_BUCKETS = (1e-5, 1e-4, 1e-3, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 50, 100)

_started = False


def init(
    *,
    service_name: str | None = None,
    environment: str | None = None,
    otlp_endpoint: str | None = None,
    otlp_headers: Mapping[str, str] | str | None = None,
    capture_message_content: bool | str | None = None,
    max_content_length: int | None = None,
    redact_content: bool | Mapping[str, str] | None = None,
    custom_attributes: Mapping[str, Any] | None = None,
    custom_metrics_attributes: Mapping[str, Any] | None = None,
    disabled_instrumentors: list[str] | None = None,
    pricing_json: str | None = None,
    disable_token_estimates: bool | None = None,
    disable_batch: bool | None = None,
    disable_metrics: bool | None = None,
    disable_events: bool | None = None,
    collect_gpu_stats: bool | None = None,
    collect_system_metrics: bool | None = None,
    capture_db_parameters: bool | None = None,
) -> None:
    """Start OpenLIT. Call it once, as early in the app as you can.

    Anything left out is read from the environment. OpenTelemetry providers the
    app has already set up are reused.

    Args:
        service_name: Names this service (``OTEL_SERVICE_NAME``).
        environment: Deployment environment, such as "production"
            (``deployment.environment.name`` in ``OTEL_RESOURCE_ATTRIBUTES``).
        otlp_endpoint: Where to send telemetry. Prints to the console if unset.
        otlp_headers: Headers for the endpoint, such as an API key. As a dict, or
            as text the way ``OTEL_EXPORTER_OTLP_HEADERS`` has them.
        capture_message_content: Record prompts and responses on spans. On by
            default. Pass "span_and_event" or "event_only" to use events.
        max_content_length: Shorten each recorded text to this many characters.
        redact_content: Hide secrets and personal data, such as API keys, emails
            and card numbers, in everything recorded. What is sent to models
            does not change. Pass {"label": "regex"} to hide more than that.
        custom_attributes: Added to every span and event. For values that change
            per request, use ``openlit.attributes``.
        custom_metrics_attributes: Added to every GenAI metric. Keep the number
            of different values low.
        disabled_instrumentors: Libraries to leave alone, such as ["httpx"].
        pricing_json: File or URL with your own model prices.
        disable_token_estimates: Record no token counts for calls whose provider
            gives none. By default they are estimated from the text.
        disable_batch: Export each span as it ends. Slow; for debugging.
        disable_metrics: Record no metrics.
        disable_events: Record no events, including exceptions.
        collect_gpu_stats: Record GPU metrics.
        collect_system_metrics: Record CPU, memory, disk and network metrics.
        capture_db_parameters: Record database query parameters. These can hold
            sensitive data.
    """
    global _started  # pylint: disable=global-statement
    given = {
        key: value
        for key, value in locals().items()
        if value is not None and key != "_started"
    }
    if _started:
        logger.warning("openlit.init() was already called; ignoring this call")
        return
    _started = True
    if "max_content_length" in given and not positive_whole(
        max_content_length, "max_content_length"
    ):
        del given["max_content_length"]
    config = {**build_config_from_environment(), **given}

    mode = _content_mode(config.get("capture_message_content", True))
    limit = config.get("max_content_length")
    redact = config.get("redact_content")
    redactor = (
        Redactor(redact if isinstance(redact, Mapping) else None) if redact else None
    )
    custom = dict(config.get("custom_attributes") or {})
    batch = not config.get("disable_batch")
    disabled = {
        _registry.canonical_name(name)
        for name in config.get("disabled_instrumentors") or ()
    }
    if "httpx" in disabled:  # httpx2 is the same client under a new name.
        disabled.add("httpx2")
    for name in sorted(disabled - _registry.REGISTRY.keys()):
        logger.warning("Unknown instrumentor in disabled_instrumentors: %r", name)

    _trace.settings["capture"] = mode is not ContentCapturingMode.NO_CONTENT
    # OpenTelemetry's packages only read the name this variable had before.
    os.environ["OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT"] = mode.name
    # Current names for HTTP and database attributes, unless the app chose others.
    os.environ.setdefault("OTEL_SEMCONV_STABILITY_OPT_IN", "http,database")
    _providers.configure_exporter(
        config.get("otlp_endpoint"), config.get("otlp_headers")
    )
    resource = _providers.build_resource(config.get("service_name"), environment)
    tracer_provider = _providers.setup_tracer_provider(resource, batch)
    meter_provider: Any = NoOpMeterProvider()
    cost_histogram = None
    if not config.get("disable_metrics"):
        meter_provider = _providers.setup_meter_provider(resource)
        if extra := config.get("custom_metrics_attributes"):
            meter_provider = _providers.MeterProviderWithAttributes(
                meter_provider, extra
            )
        cost_histogram = meter_provider.get_meter("openlit").create_histogram(
            GEN_AI_USAGE_COST,
            unit="USD",
            description="Cost of model calls.",
            explicit_bucket_boundaries_advisory=_COST_BUCKETS,
        )
    logger_provider: Any = NoOpLoggerProvider()
    if not config.get("disable_events"):
        logger_provider = _providers.setup_logger_provider(
            resource, batch, OpenLITLogProcessor(custom, redactor)
        )
        if mode in (ContentCapturingMode.SPAN_ONLY, ContentCapturingMode.NO_CONTENT):
            logger_provider = _providers.LoggerProviderWithoutDetails(logger_provider)

    _upstream.apply()
    pricing.load(config.get("pricing_json"))
    estimates = not config.get("disable_token_estimates")
    tracer_provider.add_span_processor(
        OpenLITSpanProcessor(
            pricing, custom, cost_histogram, limit, redactor, estimates
        )
    )
    options: dict[str, Any] = {
        "tracer_provider": tracer_provider,
        "meter_provider": meter_provider,
        "logger_provider": logger_provider,
        "content_capturing_mode": mode,
        "capture_parameters": bool(config.get("capture_db_parameters")),
    }
    if redactor is not None or mode in (
        ContentCapturingMode.NO_CONTENT,
        ContentCapturingMode.EVENT_ONLY,
    ):
        options["completion_hook"] = ContentHook(redactor, estimates)
    _registry.instrument(disabled, options)
    if not config.get("disable_metrics"):
        _collect_host_metrics(config, meter_provider)


def _content_mode(value: bool | str) -> ContentCapturingMode:
    if isinstance(value, str):
        try:
            return ContentCapturingMode[value.upper()]
        except KeyError:
            logger.warning("Unknown capture_message_content %r; recording none", value)
            return ContentCapturingMode.NO_CONTENT
    return ContentCapturingMode.SPAN_ONLY if value else ContentCapturingMode.NO_CONTENT


def _collect_host_metrics(config: Mapping[str, Any], meter_provider: Any) -> None:
    # pylint: disable=import-outside-toplevel
    system = config.get("collect_system_metrics")
    if system:
        try:
            from opentelemetry.instrumentation.system_metrics import (
                SystemMetricsInstrumentor,
            )

            SystemMetricsInstrumentor().instrument(meter_provider=meter_provider)
        except ImportError:
            logger.warning('For system metrics, install "openlit[system-metrics]"')
    if system or config.get("collect_gpu_stats"):
        from openlit.instrumentation.gpu import collect_gpu_metrics

        collect_gpu_metrics(meter_provider)
