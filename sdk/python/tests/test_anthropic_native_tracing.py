# pylint: disable=missing-function-docstring
"""Tests for suppressing the Anthropic SDK's own OTel spans."""

import os

import pytest

from openlit.instrumentation.anthropic import (
    _NATIVE_TRACING_ENV,
    _disable_native_anthropic_tracing,
)


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv(_NATIVE_TRACING_ENV, raising=False)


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
