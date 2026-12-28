"""Sets up the OpenTelemetry providers, or joins the ones the app already has."""

import logging
import os
from collections.abc import Callable, Mapping
from importlib import import_module
from importlib.metadata import PackageNotFoundError, version
from typing import Any
from urllib.parse import quote

from opentelemetry import logs, metrics, trace
from opentelemetry.logs import Logger, LoggerProvider
from opentelemetry.metrics import Meter, MeterProvider
from opentelemetry.sdk.logs import LoggerProvider as SDKLoggerProvider
from opentelemetry.sdk.logs import LogRecordProcessor
from opentelemetry.sdk.logs.export import (
    BatchLogRecordProcessor,
    ConsoleLogRecordExporter,
    SimpleLogRecordProcessor,
)
from opentelemetry.sdk.metrics import MeterProvider as SDKMeterProvider
from opentelemetry.sdk.metrics.export import (
    ConsoleMetricExporter,
    PeriodicExportingMetricReader,
)
from opentelemetry.sdk.resources import OTELResourceDetector, Resource
from opentelemetry.sdk.trace import TracerProvider as SDKTracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    ConsoleSpanExporter,
    SimpleSpanProcessor,
)
from opentelemetry.semconv.attributes.deployment_attributes import (
    DEPLOYMENT_ENVIRONMENT_NAME,
)
from opentelemetry.semconv.attributes.service_attributes import SERVICE_NAME
from opentelemetry.semconv.attributes.telemetry_attributes import (
    TELEMETRY_DISTRO_NAME,
    TELEMETRY_DISTRO_VERSION,
)

from openlit._upstream import put_first

logger = logging.getLogger(__name__)

_DETAILS_EVENT = "gen_ai.client.inference.operation.details"


def _distro_version() -> dict[str, str]:
    try:
        return {TELEMETRY_DISTRO_VERSION: version("openlit")}
    except PackageNotFoundError:  # Run from a copy of the source.
        return {}


def build_resource(service_name: str | None, environment: str | None) -> Resource:
    """Describe this service. Arguments win over ``OTEL_RESOURCE_ATTRIBUTES``."""
    detected = OTELResourceDetector().detect().attributes
    environment = str(
        environment or detected.get(DEPLOYMENT_ENVIRONMENT_NAME) or "default"
    )
    return Resource.create(
        {
            SERVICE_NAME: service_name or detected.get(SERVICE_NAME) or "default",
            DEPLOYMENT_ENVIRONMENT_NAME: environment,
            TELEMETRY_DISTRO_NAME: "openlit",
            **_distro_version(),
        }
    )


def configure_exporter(endpoint: str | None, headers: Any) -> None:
    """Pass the OTLP settings on through the standard variables."""
    if endpoint is not None:
        os.environ["OTEL_EXPORTER_OTLP_ENDPOINT"] = endpoint
    if headers is not None:
        if isinstance(headers, Mapping):
            headers = ",".join(
                f"{key}={quote(str(value), safe='')}" for key, value in headers.items()
            )
        os.environ["OTEL_EXPORTER_OTLP_HEADERS"] = headers


def setup_tracer_provider(resource: Resource, batch: bool) -> SDKTracerProvider:
    """Return the global tracer provider, creating one if the app has none."""
    current = trace.get_tracer_provider()
    if isinstance(current, SDKTracerProvider):
        return current
    provider = SDKTracerProvider(resource=resource)
    for exporter, is_console in _exporters("traces", ConsoleSpanExporter):
        simple = is_console or not batch
        provider.add_span_processor(
            (SimpleSpanProcessor if simple else BatchSpanProcessor)(exporter)
        )
    trace.set_tracer_provider(provider)
    return provider


def setup_logger_provider(
    resource: Resource, batch: bool, processor: LogRecordProcessor
) -> LoggerProvider:
    """Return the global logger provider, creating one if the app has none."""
    current = logs.get_logger_provider()
    if isinstance(current, SDKLoggerProvider):
        put_first(current, processor)
        return current
    provider = SDKLoggerProvider(resource=resource)
    provider.add_log_record_processor(processor)
    for exporter, is_console in _exporters("logs", ConsoleLogRecordExporter):
        simple = is_console or not batch
        provider.add_log_record_processor(
            (SimpleLogRecordProcessor if simple else BatchLogRecordProcessor)(exporter)
        )
    logs.set_logger_provider(provider)
    return provider


def setup_meter_provider(resource: Resource) -> MeterProvider:
    """Return the global meter provider, creating one if the app has none."""
    current = metrics.get_meter_provider()
    if isinstance(current, SDKMeterProvider):
        return current
    provider = SDKMeterProvider(
        resource=resource,
        metric_readers=[
            PeriodicExportingMetricReader(exporter)
            for exporter, _ in _exporters("metrics", ConsoleMetricExporter)
        ],
    )
    metrics.set_meter_provider(provider)
    return provider


_OTLP_EXPORTERS = {
    "traces": ("trace_exporter", "OTLPSpanExporter"),
    "metrics": ("metric_exporter", "OTLPMetricExporter"),
    "logs": ("log_exporter", "OTLPLogExporter"),
}


def _exporters(signal: str, console: Callable[[], Any]):
    """Yield ``(exporter, is_console)`` for one signal."""
    variable = f"OTEL_{signal.upper()}_EXPORTER"
    names = [n.strip().lower() for n in os.getenv(variable, "").split(",") if n.strip()]
    if not names:
        has_endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT") or os.getenv(
            f"OTEL_EXPORTER_OTLP_{signal.upper()}_ENDPOINT"
        )
        names = ["otlp" if has_endpoint else "console"]
    for name in names:
        if name == "otlp":
            if exporter := _otlp_exporter(signal):
                yield exporter, False
        elif name == "console":
            yield console(), True
        elif name != "none":
            logger.warning("Ignoring unknown exporter %r in %s", name, variable)


def _otlp_exporter(signal: str) -> Any:
    # Imported here because each protocol pulls in a heavy dependency.
    protocol = os.getenv(f"OTEL_EXPORTER_OTLP_{signal.upper()}_PROTOCOL") or os.getenv(
        "OTEL_EXPORTER_OTLP_PROTOCOL", ""
    )
    transport = "grpc" if protocol == "grpc" else "http"
    module, name = _OTLP_EXPORTERS[signal]
    try:
        exporters = import_module(
            f"opentelemetry.exporter.otlp.proto.{transport}.{module}"
        )
    except ImportError as error:
        # Sending over HTTP instead would not work: gRPC has a port of its own.
        logger.error(
            "Not exporting %s: OTLP over gRPC needs "
            "'pip install \"openlit[grpc]\"', or set "
            "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf (%s)",
            signal,
            error,
        )
        return None
    return getattr(exporters, name)()


class _InstrumentWithAttributes:
    """Adds fixed attributes to everything one instrument records."""

    def __init__(self, instrument: Any, attributes: Mapping[str, Any]) -> None:
        self._instrument = instrument
        self._attributes = attributes

    def __getattr__(self, name: str) -> Any:
        method = getattr(self._instrument, name)
        if name not in ("add", "record", "set"):
            return method
        return lambda amount, attributes=None, context=None: method(
            amount, {**self._attributes, **(attributes or {})}, context
        )


class _MeterWithAttributes:
    def __init__(self, meter: Meter, attributes: Mapping[str, Any]) -> None:
        self._meter = meter
        self._attributes = attributes

    def __getattr__(self, name: str) -> Any:
        create = getattr(self._meter, name)
        if not name.startswith("create_") or "observable" in name:
            return create
        return lambda *args, **kwargs: _InstrumentWithAttributes(
            create(*args, **kwargs), self._attributes
        )


class MeterProviderWithAttributes(MeterProvider):
    """Gives instrumentations meters that add your ``custom_metrics_attributes``."""

    def __init__(self, provider: MeterProvider, attributes: Mapping[str, Any]) -> None:
        self._provider = provider
        self._attributes = dict(attributes)

    def get_meter(self, *args: Any, **kwargs: Any) -> Any:
        return _MeterWithAttributes(
            self._provider.get_meter(*args, **kwargs), self._attributes
        )


class _LoggerWithoutDetails(Logger):
    """Skips the event that repeats what the inference span already says."""

    # pylint: disable=super-init-not-called
    def __init__(self, wrapped: Logger) -> None:
        self._wrapped = wrapped

    def enabled(self, **kwargs: Any) -> bool:
        if kwargs.get("event_name") == _DETAILS_EVENT:
            return False
        return self._wrapped.enabled(**kwargs)

    def emit(self, *args: Any, **kwargs: Any) -> None:
        self._wrapped.emit(*args, **kwargs)


class LoggerProviderWithoutDetails(LoggerProvider):
    """Gives instrumentations loggers that emit exceptions but no span copies."""

    def __init__(self, provider: LoggerProvider) -> None:
        self._provider = provider

    def get_logger(self, *args: Any, **kwargs: Any) -> Logger:
        return _LoggerWithoutDetails(self._provider.get_logger(*args, **kwargs))
