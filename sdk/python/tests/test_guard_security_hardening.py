# pylint: disable=missing-class-docstring, missing-function-docstring, too-few-public-methods
"""Security-hardening regression tests for the guard subsystem.

Covers: the Custom guard no longer leaking the matched substring into the
telemetry explanation, and redaction preserving content beyond the scan cap.
"""

from openlit.guard._base import GuardAction, GuardPhase
from openlit.guard.custom import Custom
from openlit.guard.pii import PII


class TestCustomGuardDoesNotLeakMatch:
    def test_explanation_omits_matched_secret(self):
        secret = "sk-supersecret-abcdef0123456789"
        guard = Custom(action="deny", pattern=r"sk-[a-z0-9]+")
        result = guard.evaluate(f"key is {secret}")
        assert result.action == GuardAction.DENY
        assert secret not in result.explanation
        assert "sk-" not in result.explanation


class TestRedactionPreservesTailBeyondScanCap:
    def test_tail_after_cap_is_not_dropped(self):
        head = "contact a@b.com now "
        tail = "X" * 200
        guard = PII(action="redact", max_scan_length=len(head))
        result = guard.run(head + tail, GuardPhase.PREFLIGHT)
        assert result.transformed_text is not None
        assert "[REDACTED:email]" in result.transformed_text
        # The content beyond the scan cap must survive untouched.
        assert result.transformed_text.endswith(tail)
