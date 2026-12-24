# pylint: disable=missing-class-docstring, missing-function-docstring
"""Tests for openlit-instrument CLI boolean flag parsing and env propagation."""

import os
import subprocess
import sys

import pytest

from openlit.cli.main import parse_arguments, run, set_environment_from_cli_args

CAPTURE_ENV_VAR = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT"
OTHER_CAPTURE_ENV_VAR = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT"


@pytest.fixture(autouse=True)
def _restore_environment(monkeypatch):
    """The CLI writes to the environment; keep that inside each test."""
    monkeypatch.setattr(os, "environ", os.environ.copy())


def parse(monkeypatch, argv):
    monkeypatch.setattr("sys.argv", ["openlit-instrument"] + argv)
    return parse_arguments()


class TestBooleanFlags:
    def test_negation_flag_parses_false(self, monkeypatch):
        """--no_capture_message_content must parse instead of erroring."""
        args, command = parse(
            monkeypatch, ["--no_capture_message_content", "python", "app.py"]
        )
        assert args.capture_message_content is False
        assert command == ["python", "app.py"]

    def test_positive_flag_parses_true(self, monkeypatch):
        args, _ = parse(monkeypatch, ["--capture_message_content", "python", "app.py"])
        assert args.capture_message_content is True

    def test_flags_with_hyphens(self, monkeypatch):
        """The documentation writes flags this way."""
        argv = ["--service-name", "app", "--no-capture-message-content", "python"]
        args, command = parse(monkeypatch, argv)
        assert args.service_name == "app"
        assert args.capture_message_content is False
        assert command == ["python"]

    def test_omitted_flag_stays_none(self, monkeypatch):
        """An unset boolean flag must be distinguishable from an explicit False."""
        args, _ = parse(monkeypatch, ["python", "app.py"])
        assert args.capture_message_content is None
        assert args.disable_batch is None

    def test_explicit_false_is_exported(self, monkeypatch):
        monkeypatch.delenv(CAPTURE_ENV_VAR, raising=False)
        args, _ = parse(
            monkeypatch, ["--no_capture_message_content", "python", "app.py"]
        )
        set_environment_from_cli_args(args)
        assert os.environ[CAPTURE_ENV_VAR] == "false"
        monkeypatch.delenv(CAPTURE_ENV_VAR, raising=False)

    def test_omitted_flag_exports_nothing(self, monkeypatch):
        monkeypatch.delenv("OPENLIT_DISABLE_BATCH", raising=False)
        args, _ = parse(monkeypatch, ["python", "app.py"])
        set_environment_from_cli_args(args)
        assert "OPENLIT_DISABLE_BATCH" not in os.environ

    def test_conflicting_flags_rejected(self, monkeypatch):
        """Specifying both positive and negative forms must be rejected."""
        with pytest.raises(SystemExit):
            parse(
                monkeypatch,
                [
                    "--capture_message_content",
                    "--no_capture_message_content",
                    "python",
                    "app.py",
                ],
            )
        with pytest.raises(SystemExit):
            parse(
                monkeypatch,
                [
                    "--no_capture_message_content",
                    "--capture_message_content",
                    "python",
                    "app.py",
                ],
            )

    @pytest.mark.parametrize("variable", [CAPTURE_ENV_VAR, OTHER_CAPTURE_ENV_VAR])
    def test_env_var_takes_precedence_over_cli(self, monkeypatch, variable):
        for name in (CAPTURE_ENV_VAR, OTHER_CAPTURE_ENV_VAR):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv(variable, "true")
        args, _ = parse(
            monkeypatch, ["--no_capture_message_content", "python", "app.py"]
        )
        set_environment_from_cli_args(args)
        assert os.environ[variable] == "true"
        assert len({CAPTURE_ENV_VAR, OTHER_CAPTURE_ENV_VAR} & set(os.environ)) == 1


@pytest.mark.parametrize(
    ("given", "expected"),
    [
        (None, "deployment.environment.name=a%2Cb%3Dc%20d"),
        ("team=ml", "team=ml,deployment.environment.name=a%2Cb%3Dc%20d"),
        ("deployment.environment.name=x", "deployment.environment.name=x"),
    ],
)
def test_environment_joins_the_resource_attributes(monkeypatch, given, expected):
    """It has no variable of its own, and what is there already stays."""
    monkeypatch.delenv("OTEL_RESOURCE_ATTRIBUTES", raising=False)
    if given:
        monkeypatch.setenv("OTEL_RESOURCE_ATTRIBUTES", given)
    args, _ = parse(monkeypatch, ["--environment", "a,b=c d", "python"])
    set_environment_from_cli_args(args)
    assert os.environ["OTEL_RESOURCE_ATTRIBUTES"] == expected


@pytest.mark.parametrize(
    ("command", "status"), [("no-such-command", 127), ("cannot-run", 126)]
)
def test_status_of_an_app_that_does_not_start(tmp_path, command, status):
    """Scripts and containers have to notice."""
    (tmp_path / "cannot-run").write_text("not a program")
    entries = (
        ["-m", "openlit.cli.main"],
        ["-c", "import sys; from openlit.cli.main import run; sys.exit(run())"],
    )
    path = command if status == 127 else str(tmp_path / command)
    for entry in entries:
        result = subprocess.run(
            [sys.executable, *entry, path],
            capture_output=True,
            text=True,
            timeout=100,
            check=False,
        )
        assert result.returncode == status, result.stderr
        assert command in result.stderr


def test_status_of_a_failure_of_ours(monkeypatch):
    """It is not a success either."""
    monkeypatch.setattr("sys.argv", ["openlit-instrument", "python"])
    monkeypatch.setattr("openlit.cli.main.setup_python_path", None)
    assert run() == 1
