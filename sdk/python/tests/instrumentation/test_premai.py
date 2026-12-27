"""Prem AI chat, against a local server."""

import sys
from importlib import import_module

import pytest

from openlit._chat import start_chat
from openlit._integration import Integration, Patch
from openlit.instrumentation.premai import PremAIInstrumentor

premai = pytest.importorskip("premai")

MESSAGES = [{"role": "user", "content": "Weather?"}]


def reply(_path, body):
    """Answer like Prem."""
    return {
        "id": "r1",
        "created": 1,
        "model": body["model"],
        "object": "chat.completion",
        "choices": [
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {"role": "assistant", "content": "Sunny"},
            }
        ],
        "usage": {
            "prompt_tokens": 1000,
            "completion_tokens": 100,
            "total_tokens": 1100,
        },
    }


def test_every_target_exists(telemetry):
    """The installed version still has each patched method."""
    import_module("premai.resources.chat")
    instance = telemetry.instrument(PremAIInstrumentor)
    assert len(instance._patched) == len(instance.patches)


def test_chat(telemetry, server):
    """A call records its settings, usage, cost and text."""
    telemetry.instrument(PremAIInstrumentor)
    server.reply = reply
    client = premai.PremAI(api_key="test", base_url=server.url, max_retries=0)
    client.chat.completions(
        model="priced-model", messages=MESSAGES, max_completion_tokens=9
    )
    (span,) = telemetry.spans()
    attributes = span.attributes
    assert span.name == "chat priced-model"
    assert attributes["gen_ai.provider.name"] == "premai"
    assert attributes["gen_ai.request.max_tokens"] == 9
    assert attributes["gen_ai.usage.cost"] == pytest.approx(1.2)
    assert attributes["gen_ai.output.messages"][0]["parts"][0]["content"] == "Sunny"


async def test_async_and_error(telemetry, server):
    """Async calls are recorded, whether they work or fail."""
    telemetry.instrument(PremAIInstrumentor)
    client = premai.AsyncPremAI(api_key="test", base_url=server.url, max_retries=0)
    server.reply = reply
    await client.chat.completions(model="m", messages=MESSAGES)
    server.reply = lambda path, body: 500
    with pytest.raises(premai.InternalServerError):
        await client.chat.completions(model="m", messages=MESSAGES)
    worked, failed = telemetry.spans()
    assert worked.status.is_ok
    assert "InternalServerError" in failed.attributes["error.type"]


def test_patches_wait_for_the_import(telemetry, tmp_path, monkeypatch):
    """A lazy integration patches late imports, but not once uninstrumented."""
    monkeypatch.syspath_prepend(tmp_path)

    class Late(Integration):
        """Patches two modules nothing has imported yet."""

        name = "late"
        lazy = True
        patches = [
            Patch(module, "Client.create", start_chat("late"))
            for module in ("late_one", "late_two")
        ]

    for patch in Late.patches:
        (tmp_path / f"{patch.module}.py").write_text(
            "class Client:\n    def create(self, model):\n        return model\n"
        )
        monkeypatch.delitem(sys.modules, patch.module, raising=False)

    instance = telemetry.instrument(Late)
    assert not instance._patched
    import_module("late_one").Client().create("m")
    instance.uninstrument()
    import_module("late_one").Client().create("m")
    import_module("late_two").Client().create("m")
    assert [span.name for span in telemetry.spans()] == ["chat m"]
