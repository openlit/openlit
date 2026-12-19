# pylint: disable=missing-class-docstring, missing-function-docstring
"""Tests for openlit-instrument CLI parsing, environment, and exit status."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

from openlit.cli.main import parse_arguments, set_environment_from_cli_args

CAPTURE_ENV_VAR = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT"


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

    def test_env_var_takes_precedence_over_cli(self, monkeypatch):
        monkeypatch.setenv(CAPTURE_ENV_VAR, "true")
        args, _ = parse(
            monkeypatch, ["--no_capture_message_content", "python", "app.py"]
        )
        set_environment_from_cli_args(args)
        assert os.environ[CAPTURE_ENV_VAR] == "true"


def run_cli(tmp_path, *args, module=False):
    env = os.environ.copy()
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1] / "src")
    entry = (
        ["-m", "openlit.cli.main"]
        if module
        else ["-c", "import sys; from openlit.cli import run; sys.exit(run())"]
    )
    return subprocess.run(
        [sys.executable, *entry, *args],
        cwd=tmp_path,
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )


@pytest.mark.parametrize("module", [False, True])
def test_missing_target_exits_nonzero(tmp_path, module):
    target = str(tmp_path / "missing-openlit-test-command")
    result = run_cli(tmp_path, target, module=module)
    assert result.returncode == 127, result.stderr
    assert "Failed to execute command" in result.stderr
    assert target in result.stderr


@pytest.mark.skipif(os.name != "posix", reason="POSIX executable permissions")
def test_nonexecutable_target_exits_nonzero(tmp_path):
    target = tmp_path / "not-executable"
    target.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    target.chmod(0o644)
    result = run_cli(tmp_path, str(target))
    assert result.returncode == 126, result.stderr
    assert "Failed to execute command" in result.stderr


@pytest.mark.skipif(os.name != "posix", reason="POSIX process replacement")
@pytest.mark.parametrize("status", [0, 23])
def test_cli_preserves_child_exit_status(tmp_path, status):
    result = run_cli(tmp_path, sys.executable, "-S", "-c", f"raise SystemExit({status})")
    assert result.returncode == status, result.stderr
