"""The SDK reports errors through its own loggers, not the root logger."""

import logging

import pytest
from opentelemetry.sdk.trace import TracerProvider

import openlit
from openlit.__helpers import get_env_variable


@pytest.fixture(name="bare_root")
def bare_root_logger(monkeypatch):
    """Return a way to empty the root logger's handlers during the test call.

    `logging.error()` calls `logging.basicConfig()` when the root logger has no
    handler. pytest attaches its capture handlers for the test call, so the
    list has to be emptied inside the test to behave like an application that
    has not configured logging.
    """
    root = logging.getLogger()

    def empty():
        monkeypatch.setattr(root, "handlers", [])
        return root

    return empty


def test_trace_error_does_not_configure_the_root_logger(monkeypatch, bare_root):
    """A traced function that raises must not add a root handler."""
    provider = TracerProvider()
    monkeypatch.setattr(openlit.t, "get_tracer_provider", lambda: provider)
    monkeypatch.setattr(openlit.OpenlitConfig, "application_name", "app", raising=False)
    monkeypatch.setattr(openlit.OpenlitConfig, "environment", "test", raising=False)

    @openlit.trace
    def fail():
        raise ValueError("application error")

    root = bare_root()
    with pytest.raises(ValueError):
        fail()

    assert root.handlers == []
    provider.shutdown()


def test_missing_env_variable_does_not_configure_the_root_logger(
    monkeypatch, bare_root
):
    """A missing required setting must not add a root handler."""
    monkeypatch.delenv("OPENLIT_TEST_MISSING", raising=False)

    root = bare_root()
    with pytest.raises(RuntimeError):
        get_env_variable("OPENLIT_TEST_MISSING", None, "missing setting")

    assert root.handlers == []


def test_trace_error_is_logged_by_the_openlit_logger(monkeypatch, caplog):
    """The error record still reaches handlers, under the SDK's logger name."""
    provider = TracerProvider()
    monkeypatch.setattr(openlit.t, "get_tracer_provider", lambda: provider)
    monkeypatch.setattr(openlit.OpenlitConfig, "application_name", "app", raising=False)
    monkeypatch.setattr(openlit.OpenlitConfig, "environment", "test", raising=False)

    @openlit.trace
    def fail():
        raise ValueError("application error")

    with caplog.at_level(logging.ERROR), pytest.raises(ValueError):
        fail()

    records = [r for r in caplog.records if "Error in fail" in r.getMessage()]
    assert [r.name for r in records] == ["openlit"]
    provider.shutdown()
