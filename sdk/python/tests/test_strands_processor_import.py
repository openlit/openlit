"""The Strands span processor must be importable.

It once imported ``truncate_content`` and ``truncate_message_content`` from
``openlit.instrumentation.strands.utils``, which defines neither, so the module
failed to load and Strands traces were never enriched.
"""

import importlib
import types


def test_strands_processor_imports():
    module = importlib.import_module("openlit.instrumentation.strands.processor")

    assert callable(module.truncate_content)
    assert callable(module.truncate_message_content)
    assert hasattr(module, "StrandsSpanProcessor")


def _emit(monkeypatch, capture_message_content):
    module = importlib.import_module("openlit.instrumentation.strands.processor")
    emitted = {}
    monkeypatch.setattr(
        module,
        "extract_content_from_events",
        lambda span, operation: ([], [], "secret system prompt", None),
    )
    monkeypatch.setattr(
        module,
        "emit_strands_inference_event",
        lambda **kwargs: emitted.update(kwargs),
    )
    processor = module.StrandsSpanProcessor(
        "0", "env", "app", capture_message_content, {}, True
    )
    span = types.SimpleNamespace(events=[])
    processor._emit_chat_inference_event(span, {}, "host", 443)
    assert emitted, "inference event was not emitted"
    return emitted


def test_system_instructions_are_not_emitted_when_content_capture_is_off(monkeypatch):
    assert "system_instructions" not in _emit(monkeypatch, False)


def test_system_instructions_are_emitted_when_content_capture_is_on(monkeypatch):
    assert _emit(monkeypatch, True)["system_instructions"] == "secret system prompt"
