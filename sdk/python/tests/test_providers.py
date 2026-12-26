"""How OpenLIT sets up exporting."""

import os
import sys

from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.util.re import parse_env_headers

from openlit import _providers


def test_headers_arrive_as_given(monkeypatch):
    """Commas, spaces and percent signs have a meaning in the variable."""
    # Set first, so that it is taken back after the test.
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_HEADERS", "")
    _providers.configure_exporter(None, {"x-key": "a,b%41 c=d", "x-other": "é"})
    headers = parse_env_headers(os.environ["OTEL_EXPORTER_OTLP_HEADERS"], liberal=True)
    assert headers["x-key"] == "a,b%41 c=d"
    assert headers["x-other"] == "é"
    _providers.configure_exporter(None, "x-key=a%2Cb")
    assert os.environ["OTEL_EXPORTER_OTLP_HEADERS"] == "x-key=a%2Cb"


def test_grpc_is_an_extra(monkeypatch, caplog):
    """Without it the app runs on, and the log says what to install."""
    monkeypatch.setenv("OTEL_TRACES_EXPORTER", "otlp")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "grpc")
    module = "opentelemetry.exporter.otlp.proto.grpc.trace_exporter"
    monkeypatch.setitem(sys.modules, module, None)
    assert not list(_providers._exporters("traces", None))
    assert "openlit[grpc]" in caplog.text
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
    ((exporter, is_console),) = _providers._exporters("traces", None)
    assert isinstance(exporter, OTLPSpanExporter)
    assert not is_console
