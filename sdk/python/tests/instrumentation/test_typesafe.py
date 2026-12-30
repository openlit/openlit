"""TypeSafe System One, against a local server."""

import json

import pytest

from openlit.instrumentation.typesafe import TypeSafeInstrumentor

typesafe_sdk = pytest.importorskip("typesafe_sdk")

QUESTIONS = {"billing": typesafe_sdk.Noul(instructions="Is this about billing?")}


def reply(_path, _body):
    """Answer like TypeSafe."""
    answer = {"type": "noul", "noul": 0.9, "confidence": 0.8}
    return {
        "model": "real-model",
        "answers": {"billing": answer},
        "usage": {"input_tokens": 1000, "output_tokens": 100},
    }


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    instance = telemetry.instrument(TypeSafeInstrumentor)
    assert len(instance._patched) == len(instance.patches)


def test_system_one(telemetry, server):
    """State and questions go in, typed answers come out."""
    telemetry.instrument(TypeSafeInstrumentor)
    server.reply = reply
    with typesafe_sdk.TypeSafeClient(
        api_key="test", base_url=server.url, model="priced-model"
    ) as client:
        client.system_one("Charged twice", QUESTIONS)
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "generate_content priced-model"
    assert attributes["gen_ai.provider.name"] == "typesafe"
    assert attributes["gen_ai.output.type"] == "json"
    assert attributes["gen_ai.response.model"] == "real-model"
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    asked = json.loads(attributes["gen_ai.input.messages"][0]["parts"][0]["content"])
    assert asked["state"] == "Charged twice"
    assert asked["questions"]["billing"]["instructions"] == "Is this about billing?"
    said = json.loads(attributes["gen_ai.output.messages"][0]["parts"][0]["content"])
    assert said["billing"]["noul"] == 0.9


async def test_async_and_error(telemetry, server):
    """Async calls are recorded, whether they work or fail."""
    telemetry.instrument(TypeSafeInstrumentor)
    async with typesafe_sdk.AsyncTypeSafeClient(
        api_key="test", base_url=server.url
    ) as client:
        server.reply = reply
        await client.system_one(state="s", questions=QUESTIONS, model="m")
        server.reply = lambda path, body: 400
        with pytest.raises(typesafe_sdk.TypeSafeAPIError):
            await client.system_one(state="s", questions=QUESTIONS, model="m")
    worked, failed = telemetry.spans()
    assert worked.name == "generate_content m"
    assert not failed.status.is_ok
