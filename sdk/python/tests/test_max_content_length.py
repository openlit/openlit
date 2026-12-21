"""Tests for max_content_length validation and truncation behavior."""

import logging

import pytest

from openlit._config import OpenlitConfig, normalize_max_content_length
from openlit.__helpers import truncate_content


@pytest.fixture(autouse=True)
def _reset_config():
    """Reset global configuration around each test."""
    OpenlitConfig.reset_to_defaults()
    yield
    OpenlitConfig.reset_to_defaults()


def test_positive_limit_truncates_content():
    """A positive integer limit truncates long text and leaves short text."""
    OpenlitConfig.max_content_length = 10
    assert truncate_content("x" * 100) == "x" * 10 + "..."
    assert truncate_content("short") == "short"


@pytest.mark.parametrize("limit", [None, 0, -1])
def test_unset_zero_or_negative_limit_disables_truncation(limit):
    """None, zero, and negative limits leave content untouched."""
    OpenlitConfig.max_content_length = limit
    assert truncate_content("x" * 100) == "x" * 100


def test_integer_string_is_coerced_to_int(caplog):
    """A numeric string limit still works without warning."""
    OpenlitConfig.max_content_length = "10"
    with caplog.at_level(logging.WARNING, logger="openlit._config"):
        assert truncate_content("x" * 100) == "x" * 10 + "..."
    assert caplog.text == ""


@pytest.mark.parametrize(
    "invalid", ["10x", "10.5", True, False, 2.9, 10.0, [], {"limit": 10}]
)
def test_invalid_limit_warns_and_does_not_truncate(invalid, caplog):
    """Invalid limits warn and leave content untruncated."""
    OpenlitConfig.max_content_length = invalid
    with caplog.at_level(logging.WARNING, logger="openlit._config"):
        assert truncate_content("x" * 100) == "x" * 100
    assert "max_content_length" in caplog.text
    assert "expected an integer" in caplog.text


def test_invalid_limit_warns_only_once_for_repeated_truncation(caplog):
    """Repeated truncation with the same invalid direct assignment warns once."""
    OpenlitConfig.max_content_length = "repeated-invalid-limit"
    with caplog.at_level(logging.WARNING, logger="openlit._config"):
        assert truncate_content("x" * 100) == "x" * 100
        assert truncate_content("y" * 100) == "y" * 100
    warnings = [r for r in caplog.records if r.name == "openlit._config"]
    assert len(warnings) == 1


@pytest.mark.parametrize("invalid", [True, 2.9, "10x"])
def test_update_config_rejects_invalid_limit(invalid, caplog):
    """update_config ignores invalid limits with a warning."""
    with caplog.at_level(logging.WARNING, logger="openlit._config"):
        OpenlitConfig.update_config(
            environment="default",
            application_name="default",
            otlp_endpoint=None,
            otlp_headers=None,
            disable_batch=False,
            capture_message_content=True,
            metrics_dict={},
            disable_metrics=True,
            pricing_info={},
            max_content_length=invalid,
        )
    assert OpenlitConfig.max_content_length is None
    assert "max_content_length" in caplog.text


def test_update_config_normalizes_valid_string_limit():
    """update_config stores integer strings as ints."""
    OpenlitConfig.update_config(
        environment="default",
        application_name="default",
        otlp_endpoint=None,
        otlp_headers=None,
        disable_batch=False,
        capture_message_content=True,
        metrics_dict={},
        disable_metrics=True,
        pricing_info={},
        max_content_length="42",
    )
    assert OpenlitConfig.max_content_length == 42


def test_normalize_max_content_length():
    """Normalization accepts integers and rejects booleans and floats."""
    assert normalize_max_content_length(None) is None
    assert normalize_max_content_length(42) == 42
    assert normalize_max_content_length("42") == 42
    assert normalize_max_content_length(True) is None
    assert normalize_max_content_length(2.9) is None
