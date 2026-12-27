"""``openlit.init()`` in a fresh process, the way apps use it."""

import json
import os
import subprocess
import sys
import textwrap

import pytest

SETUP = """
import json, sys
from opentelemetry import metrics, trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
import openlit
"""


def run(code, **env):
    """Run code in a new interpreter and return the JSON it prints last."""
    clean = {
        k: v for k, v in os.environ.items() if not k.startswith(("OTEL", "OPENLIT"))
    }
    quiet = {
        f"OTEL_{signal}_EXPORTER": "none" for signal in ("TRACES", "METRICS", "LOGS")
    }
    result = subprocess.run(
        [sys.executable, "-c", SETUP + textwrap.dedent(code)],
        env={**clean, **quiet, **env},
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout.splitlines()[-1]), result.stderr


RESOURCE = "print(json.dumps(dict(trace.get_tracer_provider().resource.attributes)))"


def test_resource():
    """The service is described once, on the resource."""
    resource, _ = run(
        f"openlit.init(service_name='shop', environment='prod')\n{RESOURCE}"
    )
    assert resource["service.name"] == "shop"
    assert resource["deployment.environment.name"] == "prod"
    assert "deployment.environment" not in resource
    assert resource["telemetry.sdk.name"] == "opentelemetry"
    assert resource["telemetry.distro.name"] == "openlit"


def test_environment_variables():
    """Settings come from the environment, and arguments win over them."""
    env = {
        "OTEL_SERVICE_NAME": "env-name",
        "OTEL_RESOURCE_ATTRIBUTES": "deployment.environment.name=staging,team=ml",
    }
    resource, _ = run(f"openlit.init(service_name='argument')\n{RESOURCE}", **env)
    assert resource["service.name"] == "argument"
    assert resource["deployment.environment.name"] == "staging"
    assert resource["team"] == "ml"
    resource, _ = run(f"openlit.init(environment='argument')\n{RESOURCE}", **env)
    assert resource["deployment.environment.name"] == "argument"


def test_joins_existing_provider():
    """An app that already set up OpenTelemetry keeps its provider."""
    attributes, _ = run(
        """
        exporter = InMemorySpanExporter()
        provider = TracerProvider()
        provider.add_span_processor(SimpleSpanProcessor(exporter))
        trace.set_tracer_provider(provider)
        openlit.init()
        assert trace.get_tracer_provider() is provider
        with trace.get_tracer("app").start_as_current_span("work"):
            pass
        print(json.dumps(dict(exporter.get_finished_spans()[0].attributes)))
        """,
        OPENLIT_CUSTOM_ATTRIBUTES='{"team": "x"}',
    )
    assert attributes == {"team": "x"}


def test_libraries_are_instrumented_when_imported():
    """init() imports no library itself, and import order does not matter."""
    pytest.importorskip("groq")
    before, after = run(
        """
        openlit.init()
        before = [n for n in ("groq", "openai", "langchain_core") if n in sys.modules]
        from groq.resources.chat.completions import Completions
        print(json.dumps([before, hasattr(Completions.create, "__wrapped__")]))
        """
    )[0]
    assert before == []
    assert after


@pytest.mark.parametrize("order", ["import httpx2, httpx", "import httpx2", "pass"])
def test_libraries_that_import_each_other(order):
    """Loading one instrumentation can import the library of another."""
    pytest.importorskip("httpx2")
    wrapped, errors = run(
        f"""
        {order}
        openlit.init()
        import httpx, httpx2
        clients = httpx.HTTPTransport, httpx2.HTTPTransport
        print(json.dumps([hasattr(c.handle_request, "__wrapped__") for c in clients]))
        """
    )
    assert wrapped == [True, True], errors
    assert "Could not instrument" not in errors


def test_disabled_and_unknown_instrumentors():
    """Names are forgiving, and mistakes are reported."""
    pytest.importorskip("groq")
    wrapped, errors = run(
        """
        openlit.init(disabled_instrumentors=["Groq", "nonsense"])
        from groq.resources.chat.completions import Completions
        print(json.dumps(hasattr(Completions.create, "__wrapped__")))
        """
    )
    assert not wrapped
    assert "nonsense" in errors


def test_upstream_packages_get_the_content_setting():
    """They read it under an older name, and know only modes."""
    mode, _ = run(
        """
        from opentelemetry.util.genai.utils import get_content_capturing_mode
        openlit.init()
        print(json.dumps(get_content_capturing_mode().name))
        """,
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT="false",
        OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT="true",
    )
    assert mode == "NO_CONTENT"


def test_a_short_script_does_not_exit_during_the_price_download():
    """Python can crash if it exits while a thread loads certificates."""
    finished, _ = run(
        """
        import time
        from openlit._pricing import Pricing
        def refresh(self, url):
            time.sleep(0.3)
            print(json.dumps(True), flush=True)
        Pricing._refresh = refresh
        Pricing().load()
        """
    )
    assert finished


def test_calling_twice_changes_nothing():
    """A second init() is ignored with a warning."""
    _, errors = run(f"openlit.init()\nopenlit.init(service_name='b')\n{RESOURCE}")
    assert "already called" in errors


def test_every_registered_instrumentor_can_be_loaded():
    """A typo in the registry would otherwise only show up as a log line."""
    from importlib import import_module

    from openlit._registry import REGISTRY

    for name, entry in REGISTRY.items():
        for path in filter(None, (entry.instrumentor, entry.extras)):
            module, _, attribute = path.partition(":")
            if module.startswith("openlit."):
                assert getattr(import_module(module), attribute), name


def test_cli_starts_openlit(tmp_path):
    """openlit-instrument runs an unchanged app with OpenLIT on."""
    app = tmp_path / "app.py"
    app.write_text("from opentelemetry import trace\nimport json\n" + RESOURCE)
    command = [sys.executable, "-m", "openlit.cli.main", "--service_name", "from-cli"]
    command += ["--environment", "a, b=c"]
    env = {
        **os.environ,
        "OTEL_TRACES_EXPORTER": "none",
        "OTEL_METRICS_EXPORTER": "none",
    }
    result = subprocess.run(
        [*command, sys.executable, str(app)],
        env={**env, "OTEL_LOGS_EXPORTER": "none"},
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
    )
    resource = json.loads(result.stdout)
    assert resource["service.name"] == "from-cli", result.stderr
    assert resource["deployment.environment.name"] == "a, b=c"


CALL = """
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from opentelemetry import logs
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import InMemoryLogRecordExporter
from opentelemetry.sdk.logs.export import SimpleLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader

class Reply(BaseHTTPRequestHandler):
    def do_POST(self):
        message = {"role": "assistant", "content": "hi"}
        choice = {"index": 0, "finish_reason": "stop", "message": message}
        body = json.dumps({
            "id": "r", "object": "chat.completion", "created": 1, "model": "gpt-4o",
            "choices": [choice],
            "usage": {"prompt_tokens": 9, "completion_tokens": 1, "total_tokens": 10},
        }).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *_): pass

server = HTTPServer(("127.0.0.1", 0), Reply)
threading.Thread(target=server.serve_forever, daemon=True).start()
spans, events, reader = (
    InMemorySpanExporter(), InMemoryLogRecordExporter(), InMemoryMetricReader()
)
tracers, loggers = TracerProvider(), LoggerProvider()
tracers.add_span_processor(SimpleSpanProcessor(spans))
loggers.add_log_record_processor(SimpleLogRecordProcessor(events))
trace.set_tracer_provider(tracers)
logs.set_logger_provider(loggers)
metrics.set_meter_provider(MeterProvider(metric_readers=[reader]))

def report(**options):
    openlit.init(disabled_instrumentors=["httpx"], **options)
    import openai
    url = f"http://127.0.0.1:{server.server_port}"
    openai.OpenAI(api_key="test", base_url=url).chat.completions.create(
        model="gpt-4o", messages=[{"role": "user", "content": "secret"}]
    )
    points = [
        dict(point.attributes)
        for resource in reader.get_metrics_data().resource_metrics
        for scope in resource.scope_metrics
        for metric in scope.metrics
        for point in metric.data.data_points
    ]
    [span] = spans.get_finished_spans()
    records = [record.log_record for record in events.get_finished_logs()]
    print(json.dumps({
        "span": {key: str(value) for key, value in span.attributes.items()},
        "events": [[r.event_name, str(dict(r.attributes))] for r in records],
        "points": points,
    }))
"""


@pytest.mark.parametrize(
    ("capture", "on_span", "on_event"),
    [
        (True, True, False),
        (False, False, False),
        ("span_and_event", True, True),
        ("event_only", False, True),
    ],
)
def test_content_goes_only_where_asked(capture, on_span, on_event):
    """Prompts are recorded once by default, and nowhere when switched off."""
    pytest.importorskip("openai")
    result, _ = run(CALL + f"report(capture_message_content={capture!r})")
    assert ("secret" in str(result["span"])) is on_span
    assert ("secret" in str(result["events"])) is on_event
    assert float(result["span"]["gen_ai.usage.cost"]) > 0
    assert result["span"]["openlit.agent.version_hash"]


def test_custom_attributes_reach_spans_events_and_metrics():
    """Both kinds of custom attributes end up where the docs say."""
    pytest.importorskip("openai")
    result, _ = run(
        CALL
        + """report(
            capture_message_content="span_and_event",
            custom_attributes={"team": "x"},
            custom_metrics_attributes={"tier": "gold"},
        )"""
    )
    assert result["span"]["team"] == "x"
    assert all("'team': 'x'" in attributes for _, attributes in result["events"])
    assert result["points"]
    assert all(point["tier"] == "gold" for point in result["points"])


def test_every_installed_library_is_instrumented():
    """Import each library after init(), as an app would, all in one process."""
    failed, errors = run(
        """
        import importlib
        from openlit._registry import REGISTRY, _installed
        openlit.init()
        failed = {}
        for name, entry in REGISTRY.items():
            if not _installed(entry.library):
                continue
            try:
                importlib.import_module(entry.library)
            except ModuleNotFoundError as error:
                # Parts of "google" come from packages of their own.
                if not entry.library.startswith(str(error.name)):
                    failed[name] = repr(error)[:200]
                continue
            except Exception as error:  # The library's own trouble, not ours.
                failed[name] = repr(error)[:200]
                continue
            path, _, attribute = entry.instrumentor.partition(":")
            instrumentor = getattr(importlib.import_module(path), attribute)()
            too_old = instrumentor._check_dependency_conflicts()
            if not too_old and not instrumentor.is_instrumented_by_opentelemetry:
                failed[name] = "not instrumented"
        print(json.dumps(failed))
        """
    )
    assert not failed, errors
    assert "Could not instrument" not in errors
