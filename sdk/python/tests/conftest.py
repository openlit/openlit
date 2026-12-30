"""Fixtures for testing instrumentations without network access or credentials."""

import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.util.genai.types import ContentCapturingMode

from openlit import _upstream
from openlit._pricing import pricing
from openlit._processor import OpenLITSpanProcessor

_upstream.apply()  # As openlit.init() does.

# For tests that start a new process.
os.environ["PYTHONPATH"] = str(Path(__file__).parents[1] / "src")

PRICES = {
    "chat": {"priced-model": {"promptPrice": 1.0, "completionPrice": 2.0}},
    "embeddings": {"priced-embedding": 1.0},
    "audio": {"priced-audio": 1.0},
    "images": {"priced-image": {"standard": {"1024x1024": 0.5}}},
}


@pytest.fixture
def telemetry():
    """Collect spans and metrics.

    ``telemetry.instrument(SomeInstrumentor)`` patches for the length of the
    test. ``telemetry.spans()`` returns finished spans, oldest first.
    """
    exporter = InMemorySpanExporter()
    reader = InMemoryMetricReader()
    tracer_provider = TracerProvider()
    pricing.set(PRICES)
    # Exporter first: enrichment must not depend on the order of processors.
    tracer_provider.add_span_processor(SimpleSpanProcessor(exporter))
    tracer_provider.add_span_processor(OpenLITSpanProcessor(pricing))
    meter_provider = MeterProvider(metric_readers=[reader])
    active = []

    def instrument(instrumentor, **options):
        instance = instrumentor()
        instance.instrument(
            tracer_provider=tracer_provider,
            meter_provider=meter_provider,
            content_capturing_mode=options.pop(
                "content_capturing_mode", ContentCapturingMode.SPAN_ONLY
            ),
            **options,
        )
        active.append(instance)
        return instance

    def metrics():
        data = reader.get_metrics_data()
        return {
            metric.name: list(metric.data.data_points)
            for resource in (data.resource_metrics if data else ())
            for scope in resource.scope_metrics
            for metric in scope.metrics
        }

    yield SimpleNamespace(
        instrument=instrument,
        spans=exporter.get_finished_spans,
        metrics=metrics,
        tracer=tracer_provider.get_tracer("test"),
        tracer_provider=tracer_provider,
    )
    for instance in active:
        instance.uninstrument()


def _event(item):
    """Format one server-sent event, named by its type as Anthropic does."""
    named = isinstance(item, dict) and item.get("type")
    name = f"event: {named}\n" if named else ""
    return f"{name}data: {json.dumps(item)}\n\n"


@pytest.fixture
def server():
    """Run a local HTTP server standing in for a provider.

    Set ``server.reply`` to a function of (path, request body) returning a dict
    for a JSON response, a list for a server-sent event stream, or an int for an
    error status. ``server.url`` is the base URL; ``server.requests`` the log.
    """
    state = SimpleNamespace(reply=lambda path, body: {}, requests=[], url="")

    class Handler(BaseHTTPRequestHandler):
        """Answers with whatever ``reply`` returns."""

        def log_message(self, *_args):
            """Keep test output clean."""

        def do_POST(self):  # pylint: disable=invalid-name
            """Handle any request."""
            raw = self.rfile.read(int(self.headers.get("content-length") or 0))
            try:
                body = json.loads(raw)
            except ValueError:
                body = raw
            state.requests.append((self.path, body))
            reply = state.reply(self.path, body)
            stream = isinstance(reply, list)
            if stream:
                data = "".join(map(_event, reply))
                # Google's streams end without the mark that OpenAI's have.
                end = "" if "streamGenerate" in self.path else "data: [DONE]\n\n"
                payload = f"{data}{end}".encode()
            else:
                payload = json.dumps({} if isinstance(reply, int) else reply).encode()
            self.send_response(reply if isinstance(reply, int) else 200)
            self.send_header(
                "content-type", "text/event-stream" if stream else "application/json"
            )
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_GET = do_DELETE = do_PUT = do_PATCH = do_POST

    http_server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=http_server.serve_forever, daemon=True).start()
    state.url = f"http://127.0.0.1:{http_server.server_port}"
    yield state
    http_server.shutdown()
    http_server.server_close()
