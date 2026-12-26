"""Real clients' calls, which every OpenLIT SDK has to record the same way.

The cases live in ``sdk/shared/cases/clients.json``. The TypeScript SDK runs them too.
"""

import json
from importlib import import_module
from operator import attrgetter
from pathlib import Path

import pytest

from openlit._registry import REGISTRY

FILE = Path(__file__).parents[2] / "shared/cases/clients.json"
CASES = json.loads(FILE.read_text(encoding="utf-8"))["cases"]


def _client(name, url):
    if name == "openai":
        return pytest.importorskip("openai").OpenAI(
            api_key="test", base_url=f"{url}/v1", max_retries=0
        )
    if name == "anthropic":
        return pytest.importorskip("anthropic").Anthropic(
            api_key="test", base_url=url, max_retries=0
        )
    if name == "google-genai":
        return pytest.importorskip("google.genai").Client(
            api_key="test", http_options={"base_url": url}
        )
    return pytest.importorskip("ollama").Client(host=url)


def recorded(span):
    """Return a span's name, kind and attributes, as JSON has them."""
    found = json.loads(json.dumps(dict(span.attributes), default=str))
    return {"name": span.name, "kind": span.kind.name, "attributes": found}


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
def test_client(telemetry, server, case):
    """The same call and answer give the same span."""
    client = _client(case["client"], server.url)
    _library, *paths = REGISTRY[case["client"]]
    for path in filter(None, paths):
        module, name = path.split(":")
        telemetry.instrument(getattr(import_module(module), name))
    server.reply = lambda _path, _body: case["reply"]
    result = attrgetter(case["method"])(client)(
        *case.get("args", ()), **case.get("request", {})
    )
    if isinstance(case["reply"], list):
        list(result)
    (span,) = map(recorded, telemetry.spans())
    ignored = ("server.", "gen_ai.usage.cost", "gen_ai.response.time_to_first_chunk")
    attributes = {
        key: value
        for key, value in span["attributes"].items()
        if not key.startswith(ignored)
    }
    assert {**span, "attributes": attributes} == case["expected"]
