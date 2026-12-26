"""Reading settings from environment variables."""

import pytest

from openlit.cli.config import PARAMETER_CONFIG, build_config_from_environment


@pytest.mark.parametrize(
    ("variable", "value", "name", "expected"),
    [
        ("OPENLIT_DISABLE_BATCH", "true", "disable_batch", True),
        ("OPENLIT_MAX_CONTENT_LENGTH", "100", "max_content_length", 100),
        (
            "OTEL_PYTHON_DISABLED_INSTRUMENTATIONS",
            "openai, httpx",
            "disabled_instrumentors",
            ["openai", "httpx"],
        ),
        ("OPENLIT_CUSTOM_ATTRIBUTES", '{"a": 1}', "custom_attributes", {"a": 1}),
        *(
            (
                f"OTEL_INSTRUMENTATION_GENAI_CAPTURE_{name}",
                value,
                "capture_message_content",
                expected,
            )
            for name in ("CONTENT", "MESSAGE_CONTENT")
            for value, expected in {
                "true": True,
                "false": False,
                "SPAN_AND_EVENT": "span_and_event",
            }.items()
        ),
    ],
)
def test_values_are_converted(monkeypatch, variable, value, name, expected):
    """Every value arrives as the type ``init()`` takes."""
    monkeypatch.setenv(variable, value)
    assert build_config_from_environment()[name] == expected


@pytest.mark.parametrize(
    ("variable", "value"),
    [
        ("OPENLIT_CUSTOM_ATTRIBUTES", "[1]"),
        ("OPENLIT_CUSTOM_ATTRIBUTES", "not json"),
        ("OPENLIT_MAX_CONTENT_LENGTH", "many"),
        ("OPENLIT_MAX_CONTENT_LENGTH", "2.9"),
        ("OPENLIT_MAX_CONTENT_LENGTH", "-5"),
    ],
)
def test_bad_values_are_ignored_with_a_warning(monkeypatch, caplog, variable, value):
    """A typo in the environment must not stop the app."""
    caplog.set_level("WARNING", "openlit.cli.config")  # Dynamiq raises them all.
    monkeypatch.setenv(variable, value)
    assert not build_config_from_environment()
    assert variable in caplog.text


def test_the_standard_content_variable_wins(monkeypatch):
    """The other is the name that OpenTelemetry's released packages have for it."""
    prefix = "OTEL_INSTRUMENTATION_GENAI_CAPTURE"
    monkeypatch.setenv(f"{prefix}_MESSAGE_CONTENT", "SPAN_ONLY")
    monkeypatch.setenv(f"{prefix}_CONTENT", "NO_CONTENT")
    config = build_config_from_environment()
    assert config["capture_message_content"] == "no_content"


def test_settings_match_init():
    """Every setting can be given both ways."""
    import inspect

    import openlit

    assert set(PARAMETER_CONFIG) == set(inspect.signature(openlit.init).parameters)
