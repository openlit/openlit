"""The cases every OpenLIT SDK has to agree on. They live in ``sdk/shared``."""

import json
import logging
import re
import sys
from base64 import b64encode
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import (
    InMemoryLogRecordExporter,
    SimpleLogRecordProcessor,
)
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import Status, StatusCode
from opentelemetry.util.genai.handler import TelemetryHandler
from opentelemetry.util.genai.types import (
    ContentCapturingMode,
    InputMessage,
    TextPart,
)

import openlit
from openlit import _providers, _semconv
from openlit._chat import (
    ChatStream,
    finish_embeddings,
    input_messages,
    note_hour_cache,
    read_response,
    start_chat,
    start_embeddings,
    start_remote_agent,
)
from openlit._integration import Integration, Patch
from openlit._media import (
    finish_transcription,
    set_tokens,
    start_image,
    start_speech,
    start_transcription,
)
from openlit._pricing import Pricing, pricing
from openlit._processor import ContentHook, OpenLITLogProcessor, OpenLITSpanProcessor
from openlit._redact import Redactor
from openlit._registry import REGISTRY, canonical_name
from openlit._versioning import agent_version_hash

SHARED = Path(__file__).parents[2] / "shared"


def _load(name):
    return json.loads((SHARED / name).read_text("utf-8"))


def _cases(name):
    cases = _load(f"cases/{name}.json")
    return [pytest.param(case, id=case["name"]) for case in cases]


COSTS = _load("cases/cost.json")


def _finish(attributes, hour_cache_write=0, **options):
    """Return what the processor makes of a span with these attributes."""
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    prices = Pricing()
    prices.set(COSTS["prices"])
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    provider.add_span_processor(OpenLITSpanProcessor(prices, **options))
    span = provider.get_tracer("test").start_span("s", attributes=attributes)
    usage = {"cache_creation": {"ephemeral_1h_input_tokens": hour_cache_write}}
    note_hour_cache(SimpleNamespace(span=span), usage)
    span.end()
    return json.loads(json.dumps(dict(exporter.get_finished_spans()[0].attributes)))


def test_names():
    """Attributes of our own are spelled the same everywhere."""
    for constant, name in _load("names.json")["attributes"].items():
        assert getattr(_semconv, constant) == name


@pytest.mark.parametrize("name", ["redaction.json", "tokens.json"])
def test_packaged_data_is_current(name):
    """The package carries a copy, updated with ``sdk/shared/sync.sh``."""
    packaged = Path(openlit.__file__).with_name(name)
    assert packaged.read_bytes() == (SHARED / name).read_bytes()


def _call(case):
    counted = {f"gen_ai.usage.{k}_tokens": v for k, v in case.get("known", {}).items()}
    content = {
        "gen_ai.system_instructions": case.get("instructions"),
        "gen_ai.input.messages": case["input"],
        "gen_ai.output.messages": case["output"],
        "gen_ai.tool.definitions": case.get("tools"),
    }
    return {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": case["model"],
        **{name: value for name, value in content.items() if value},
        **counted,
    }


@pytest.mark.parametrize("case", _cases("tokens"))
def test_token_estimates(case):
    """What a provider does not count is estimated the same."""
    recorded = _finish(_call(case))
    expected = case["expected"] or case.get("known", {})
    for side in ("input", "output"):
        assert recorded.get(f"gen_ai.usage.{side}_tokens") == expected.get(side)


@pytest.mark.parametrize(
    "attributes", [{"gen_ai.response.cached": True}, {"gen_ai.usage.cost": 0.5}]
)
def test_no_token_estimates_where_none_are_billed(attributes):
    """A cache answered, or the price is known without them."""
    recorded = _finish({**_call(_load("cases/tokens.json")[0]), **attributes})
    assert "gen_ai.usage.input_tokens" not in recorded


@pytest.mark.parametrize("case", COSTS["cases"], ids=lambda case: case["name"])
def test_cost(case):
    """Calls are priced the same."""
    tokens = {
        "input": "gen_ai.usage.input_tokens",
        "output": "gen_ai.usage.output_tokens",
        "cacheRead": "gen_ai.usage.cache_read.input_tokens",
        "cacheWrite": "gen_ai.usage.cache_write.input_tokens",
    }
    recorded = _finish(
        {
            "gen_ai.operation.name": case["operation"],
            "gen_ai.request.model": case["model"],
            **{name: case[key] for key, name in tokens.items() if key in case},
        },
        hour_cache_write=case.get("cacheWrite1h", 0),
    )
    expected = case["expected"]
    assert recorded.get("gen_ai.usage.cost") == (
        None if expected is None else pytest.approx(expected)
    )


@pytest.mark.parametrize("case", _cases("version_hash"))
def test_version_hash(case):
    """One agent has one version, whichever SDK it runs on."""
    inputs = {
        re.sub("[A-Z]", lambda m: f"_{m[0].lower()}", key): value
        for key, value in case["input"].items()
    }
    assert agent_version_hash(**inputs) == case["expected"]


@pytest.mark.parametrize("case", _cases("truncate"))
def test_truncation(case):
    """Long text is cut the same."""
    recorded = _finish(
        {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.input.messages": case["input"],
        },
        max_content_length=case["limit"],
    )
    assert recorded["gen_ai.input.messages"] == case["expected"]


@pytest.mark.parametrize("case", _cases("tool_result"))
def test_tool_result(case):
    """Tool results have the same shape."""
    recorded = _finish(
        {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.call.result": case["input"],
        }
    )
    assert recorded["gen_ai.tool.call.result"] == case["expected"]


@pytest.mark.parametrize("case", _cases("messages"))
def test_messages(case):
    """Chat messages are converted the same."""
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    handler = TelemetryHandler(
        tracer_provider=provider,
        content_capturing_mode=ContentCapturingMode.SPAN_ONLY,
    )
    with handler.inference("openai", request_model="m") as call:
        call.input_messages = input_messages(case["input"])
    (span,) = exporter.get_finished_spans()
    recorded = json.dumps(
        span.attributes["gen_ai.input.messages"],
        default=lambda value: (
            b64encode(value).decode() if isinstance(value, bytes) else dict(value)
        ),
    )
    assert json.loads(recorded) == case["expected"]


@pytest.mark.parametrize("case", _cases("redaction"))
def test_redaction(case):
    """Secrets and personal data are found the same."""
    value = case["input"]
    if isinstance(value, dict):
        # Joined here, so that no file holds something that looks like a real key.
        value = "".join(value["join"]) if "join" in value else value["value"]
    assert Redactor().value(value) == case["expected"]


EMAIL = "jane@example.com"


def test_redaction_covers_the_whole_span():
    """Content, errors and events are redacted. Names and ids stay."""
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    provider.add_span_processor(
        OpenLITSpanProcessor(Pricing(), redactor=Redactor(), max_content_length=8)
    )
    span = provider.get_tracer("test").start_span(
        "s", attributes={"db.query.text": f"where e = '{EMAIL}'", "user.id": EMAIL}
    )
    span.set_attribute("gen_ai.operation.name", "chat")
    span.set_attribute("gen_ai.input.messages", [{"parts": [{"content": EMAIL}]}])
    span.record_exception(ValueError(f"no such user {EMAIL}"))
    span.set_status(Status(StatusCode.ERROR, f"bad {EMAIL}"))
    span.end()
    (recorded,) = exporter.get_finished_spans()
    assert recorded.attributes["user.id"] == EMAIL
    rest = recorded.to_json().replace(f'"user.id": "{EMAIL}"', "")
    assert EMAIL not in rest
    assert "bad [REDACTED:email]" in rest
    # Cutting the text first would have left "jane@exa".
    assert "jane@" not in rest


def test_redaction_covers_events_and_hooks():
    """Also when the app exports logs, or stores content, by itself."""
    exporter = InMemoryLogRecordExporter()
    provider = LoggerProvider()
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    _providers.put_first(provider, OpenLITLogProcessor(redactor=Redactor()))
    provider.get_logger("test").emit(
        event_name="gen_ai.client.operation.exception",
        attributes={"exception.message": EMAIL},
        body={"text": EMAIL},
    )
    log = exporter.get_finished_logs()[0]
    assert log.log_record.attributes["exception.message"] == "[REDACTED:email]"
    assert log.log_record.body == {"text": "[REDACTED:email]"}

    seen = {}
    hook = ContentHook(Redactor())
    hook._next = type("Hook", (), {"on_completion": lambda _, **kw: seen.update(kw)})()
    hook.on_completion(inputs=[InputMessage("user", [TextPart(EMAIL)])], span=None)
    assert seen["inputs"] == [InputMessage("user", [TextPart("[REDACTED:email]")])]


def test_your_own_patterns(caplog):
    """Teams can add patterns. One that is not valid does not stop the app."""
    with caplog.at_level(logging.ERROR):
        redactor = Redactor({"ticket": r"ACME-\d+", "broken": "("})
    assert redactor.text(f"ACME-12 {EMAIL}") == "[REDACTED:ticket] [REDACTED:email]"
    assert "broken" in caplog.text


def test_a_pattern_that_is_not_a_string_does_not_stop_the_app(caplog):
    """A number, a list or null is skipped like a broken regex, not raised from init()."""
    with caplog.at_level(logging.ERROR):
        redactor = Redactor(
            {"ticket": r"ACME-\d+", "number": 12345, "list": [r"T-\d+"], "null": None}
        )
    assert redactor.text(f"ACME-12 {EMAIL}") == "[REDACTED:ticket] [REDACTED:email]"
    for label in ("number", "list", "null"):
        assert f"Ignoring redaction pattern '{label}'" in caplog.text
    # A compiled pattern is still accepted.
    assert Redactor({"ticket": re.compile(r"ACME-\d+")}).text("ACME-12 ok") == (
        "[REDACTED:ticket] ok"
    )


def test_init_survives_a_redaction_pattern_that_is_not_a_string(monkeypatch):
    """OPENLIT_REDACT_CONTENT with a number for a pattern reaches the Redactor as is."""
    monkeypatch.setenv("OPENLIT_REDACT_CONTENT", '{"employee_id": 12345}')
    config = openlit.build_config_from_environment()
    assert config["redact_content"] == {"employee_id": 12345}
    Redactor(config["redact_content"])  # raised TypeError before


FIRST_CHUNK = "gen_ai.response.time_to_first_chunk"
CALLS = _load("cases/calls.json")
PATCHES = {
    "chat": (start_chat("acme"), read_response, ChatStream),
    "text_completion": (
        start_chat("acme", operation="text_completion"),
        read_response,
        ChatStream,
    ),
    "remote_agent": (start_remote_agent("acme"), read_response, ChatStream),
    "embeddings": (start_embeddings("acme"), finish_embeddings),
    "speech": (start_speech("acme"),),
    "transcript": (start_transcription("acme"), finish_transcription),
    "image": (
        start_image("acme"),
        lambda invocation, response, _call: set_tokens(invocation, response),
    ),
}


@pytest.mark.parametrize("case", CALLS["cases"], ids=lambda case: case["name"])
def test_call(case, monkeypatch, telemetry):
    """The same call to the same provider gives the same span, whatever the SDK."""

    class Client:
        """A provider's client."""

        base_url = "https://api.acme.test/v1"

        def create(self, **_request):
            """Answer with what the case has."""
            if "chunks" in case:
                return iter(case["chunks"])
            return case["response"]

    class Acme(Integration):
        """An integration that uses the shared helpers and nothing else."""

        name = "acme"
        patches = [Patch("acme", "Client.create", *PATCHES[case["kind"]])]

    library = ModuleType("acme")
    library.Client = Client
    monkeypatch.setitem(sys.modules, "acme", library)
    telemetry.instrument(Acme)
    pricing.set(CALLS["prices"])
    answer = Client().create(**case["request"])
    if "chunks" in case:
        list(answer)
    (span,) = telemetry.spans()
    recorded = {key: _parse(value) for key, value in span.attributes.items()}
    timed = "chunks" in case and case["kind"] != "remote_agent"
    assert timed == (recorded.pop(FIRST_CHUNK, None) is not None)
    found = {"name": span.name, "attributes": recorded}
    assert json.loads(json.dumps(found)) == case["expected"]


def _parse(value):
    if isinstance(value, str) and value[:1] in ("[", "{"):
        return json.loads(value)
    return value


def test_libraries():
    """Both SDKs record what ``libraries.json`` says they do."""
    libraries = _load("libraries.json")
    web = {
        "aiohttp-client",
        "django",
        "falcon",
        "fastapi",
        "flask",
        "httpx",
        "httpx2",
        "psycopg",
        "pyramid",
        "requests",
        "starlette",
        "threading",
        "tornado",
        "urllib",
        "urllib3",
    }
    expected = {*libraries["both"], *libraries["python_only"], *web}
    assert {canonical_name(name) for name in expected} == set(REGISTRY)
