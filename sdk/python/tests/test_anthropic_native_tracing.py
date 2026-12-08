# pylint: disable=missing-function-docstring
"""Tests for suppressing the Anthropic SDK's own OTel spans."""

import os

import pytest

from openlit.instrumentation.anthropic import (
    _NATIVE_TRACING_ENV,
    AnthropicInstrumentor,
    _disable_native_anthropic_tracing,
    _restore_native_anthropic_tracing,
)
import openlit.instrumentation.anthropic as anthropic_instrumentation


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv(_NATIVE_TRACING_ENV, raising=False)
    monkeypatch.setattr(anthropic_instrumentation, "_native_tracing_users", 0)
    monkeypatch.setattr(anthropic_instrumentation, "_native_tracing_previous", None)


def test_old_sdk_is_left_alone():
    assert _disable_native_anthropic_tracing("1.13.9") is False
    assert _NATIVE_TRACING_ENV not in os.environ


def test_native_tracing_is_disabled_from_1_14():
    assert _disable_native_anthropic_tracing("1.14.0") is True
    assert os.environ[_NATIVE_TRACING_ENV] == "false"


def test_existing_choice_is_preserved(monkeypatch):
    monkeypatch.setenv(_NATIVE_TRACING_ENV, "true")
    assert _disable_native_anthropic_tracing("2.14.0") is False
    assert os.environ[_NATIVE_TRACING_ENV] == "true"


def test_unparseable_version_is_ignored():
    assert _disable_native_anthropic_tracing("unknown") is False
    assert _disable_native_anthropic_tracing(None) is False


def test_native_tracing_stays_disabled_until_last_release():
    assert _disable_native_anthropic_tracing("2.0.0") is True
    assert _disable_native_anthropic_tracing("2.0.0") is True

    _restore_native_anthropic_tracing(True)
    assert os.environ[_NATIVE_TRACING_ENV] == "false"

    _restore_native_anthropic_tracing(True)
    assert _NATIVE_TRACING_ENV not in os.environ


def test_restore_preserves_application_change(monkeypatch):
    assert _disable_native_anthropic_tracing("2.0.0") is True
    monkeypatch.setenv(_NATIVE_TRACING_ENV, "true")

    _restore_native_anthropic_tracing(True)

    assert os.environ[_NATIVE_TRACING_ENV] == "true"


def test_instrument_installs_wrappers_before_disabling_native_tracing(monkeypatch):
    from openlit._config import OpenlitConfig  # pylint: disable=import-outside-toplevel

    monkeypatch.setattr(OpenlitConfig, "metrics_dict", {}, raising=False)
    calls = []
    monkeypatch.setattr(
        anthropic_instrumentation,
        "wrap_function_wrapper",
        lambda *_args: calls.append("wrap"),
    )
    monkeypatch.setattr(
        anthropic_instrumentation,
        "_disable_native_anthropic_tracing",
        lambda _version: calls.append("disable") or True,
    )

    instrumentor = AnthropicInstrumentor()
    instrumentor._instrument()  # pylint: disable=protected-access

    assert calls == ["wrap", "wrap", "wrap", "wrap", "disable"]
    assert instrumentor._native_tracing_disabled is True
