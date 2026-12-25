"""Tests for the TopicRestriction guard."""

import pytest

from openlit.guard._base import GuardAction, GuardConfigError
from openlit.guard.topic_restriction import TopicRestriction


def test_denied_topic_is_denied():
    """A prompt classified as denied is blocked with the deny action."""
    guard = TopicRestriction(
        classifier=lambda text: "sports",
        denied=["sports"],
        action="deny",
    )
    result = guard.evaluate("football scores")

    assert result.action == GuardAction.DENY


def test_allowed_topic_passes():
    """A prompt classified as allowed passes."""
    guard = TopicRestriction(
        classifier=lambda text: "tech",
        allowed=["tech"],
        action="deny",
    )
    result = guard.evaluate("how a compiler works")

    assert result.action == GuardAction.ALLOW


def test_warn_action_is_supported():
    """Warn remains a valid action for TopicRestriction."""
    guard = TopicRestriction(
        classifier=lambda text: "sports",
        denied=["sports"],
        action="warn",
    )
    result = guard.evaluate("football scores")

    assert result.action == GuardAction.WARN


def test_redact_action_is_rejected():
    """TopicRestriction cannot transform text, so redact is a config error."""
    with pytest.raises(GuardConfigError, match="does not support action='redact'"):
        TopicRestriction(
            classifier=lambda text: "sports",
            denied=["sports"],
            action="redact",
        )
