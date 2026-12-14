"""Tests for the Custom guard."""

from openlit.guard import Custom, Pipeline
from openlit.guard._base import GuardAction, GuardPhase, GuardResult


def test_custom_redact_replaces_every_match():
    """A redact Custom guard replaces every match, not just the first."""
    guard = Custom(action="redact", pattern=r"secret-\d+")

    result = guard.run("a secret-1 b secret-22 c", GuardPhase.PREFLIGHT)

    assert result.action == GuardAction.REDACT
    assert result.transformed_text == "a [REDACTED:custom] b [REDACTED:custom] c"


def test_custom_redact_through_pipeline_drops_the_secret():
    """The pipeline hands back redacted text for a Custom redact guard."""
    pipeline = Pipeline([Custom(action="redact", pattern=r"secret-\d+")])

    result = pipeline.evaluate("token secret-123 end")

    assert result.action == GuardAction.REDACT
    assert result.transformed_text == "token [REDACTED:custom] end"
    assert "secret-123" not in result.transformed_text


def test_custom_redact_zero_width_match_reports_warning():
    """A zero-width match names no text, so the result is a warning."""
    guard = Custom(action="redact", pattern=r"(?=secret)")

    result = guard.run("secret here", GuardPhase.PREFLIGHT)

    assert result.action == GuardAction.WARN
    assert result.transformed_text is None


def test_custom_deny_keeps_text_unchanged():
    """Deny reports the match without a transformed text."""
    guard = Custom(action="deny", pattern=r"sk-[a-z0-9]+")

    result = guard.run("key sk-abc", GuardPhase.PREFLIGHT)

    assert result.action == GuardAction.DENY
    assert result.transformed_text is None


def test_custom_redact_no_match_allows():
    """Clean text is allowed and not rewritten."""
    guard = Custom(action="redact", pattern=r"secret-\d+")

    result = guard.run("nothing to see", GuardPhase.PREFLIGHT)

    assert result.action == GuardAction.ALLOW
    assert result.transformed_text is None


def test_custom_callable_is_used_when_the_pattern_does_not_match():
    """A callable still decides the result when the pattern does not match."""
    guard = Custom(
        action="deny",
        pattern=r"secret-\d+",
        callable=lambda text: (
            GuardResult(action=GuardAction.DENY, guard_name="custom")
            if "blocked" in text
            else GuardResult(guard_name="custom")
        ),
    )

    result = guard.run("this is blocked", GuardPhase.PREFLIGHT)

    assert result.action == GuardAction.DENY
