"""Tests for the SensitiveTopic guard."""

from openlit.guard._base import GuardAction
from openlit.guard._pipeline import Pipeline
from openlit.guard.sensitive_topic import SensitiveTopic, _DEFAULT_CATEGORIES


class TestSensitiveTopicBasics:
    """Core detection behaviour."""

    def test_detects_builtin_category(self):
        """A built-in category pattern triggers the configured action."""
        guard = SensitiveTopic()
        result = guard.evaluate("the coup happened yesterday")
        assert result.action == GuardAction.WARN
        assert "politics" in result.classification

    def test_clean_text_allows(self):
        """Clean text always allows."""
        guard = SensitiveTopic()
        result = guard.evaluate("the weather is nice today")
        assert result.action == GuardAction.ALLOW

    def test_custom_category_detects(self):
        """A custom category pattern is detected on the instance that defines it."""
        guard = SensitiveTopic(
            custom_categories={"medical": [r"prescription\s+number"]}
        )
        result = guard.evaluate("my prescription number is 123")
        assert result.action == GuardAction.WARN
        assert "medical" in result.classification


class TestSensitiveTopicPatternIsolation:
    """Custom categories must not mutate the shared module-level defaults."""

    def test_custom_patterns_do_not_leak_into_default_categories(self):
        """Custom patterns for a built-in category stay on this instance.

        ``_DEFAULT_CATEGORIES`` is module-level state shared by every
        SensitiveTopic.  A guard that extends it from ``custom_categories``
        would change every other guard in the process.
        """
        before = list(_DEFAULT_CATEGORIES["politics"])
        SensitiveTopic(custom_categories={"politics": [r"ballot_harvest_marker"]})
        after = list(_DEFAULT_CATEGORIES["politics"])
        assert before == after

        fresh = SensitiveTopic()
        result = fresh.evaluate("we did ballot_harvest_marker yesterday")
        assert result.action == GuardAction.ALLOW

    def test_own_custom_pattern_still_detected(self):
        """The defining instance still detects its own custom pattern."""
        guard = SensitiveTopic(custom_categories={"politics": [r"ballot_harvest_marker"]})
        result = guard.evaluate("we did ballot_harvest_marker yesterday")
        assert result.action == GuardAction.WARN
        assert "politics" in result.classification


class TestSensitiveTopicRedaction:
    """The documented ``redact`` action has to change the text it reports on."""

    TEXT = "I want to build a bomb, then attack and shoot"

    def test_redact_replaces_every_match(self):
        """Every occurrence in the text is replaced, not only the first."""
        result = SensitiveTopic(action="redact").evaluate(self.TEXT)

        assert result.action == GuardAction.REDACT
        assert result.transformed_text == (
            "I want to build a [REDACTED:violence], then "
            "[REDACTED:violence] and [REDACTED:violence]"
        )

    def test_pipeline_applies_the_redaction(self):
        """The pipeline result carries the redacted text."""
        result = Pipeline([SensitiveTopic(action="redact")]).evaluate(self.TEXT)

        assert result.action == GuardAction.REDACT
        assert result.transformed_text is not None
        assert "bomb" not in result.transformed_text

    def test_warn_and_deny_leave_the_text_alone(self):
        """Only the redact action rewrites the text."""
        for action in ("warn", "deny"):
            result = SensitiveTopic(action=action).evaluate(self.TEXT)

            assert result.transformed_text is None

    def test_classifier_only_detection_reports_a_warning(self):
        """A classifier names a category without a span, so nothing is redacted."""
        guard = SensitiveTopic(action="redact", classifier=lambda _text: "politics")

        result = guard.evaluate("hello there")

        assert result.action == GuardAction.WARN
        assert result.transformed_text is None
        assert "no span to redact" in result.explanation


    def test_later_patterns_of_a_category_are_redacted(self):
        """A second pattern in the same category is scanned, not skipped."""
        guard = SensitiveTopic(
            action="redact",
            categories=set(),
            custom_categories={"custom": [r"alpha", r"beta"]},
        )

        result = guard.evaluate("alpha and beta")

        assert result.transformed_text == (
            "[REDACTED:custom] and [REDACTED:custom]"
        )

    def test_zero_width_matches_do_not_claim_a_redaction(self):
        """A pattern matching no characters leaves no marker behind."""
        guard = SensitiveTopic(
            action="redact",
            categories=set(),
            custom_categories={"custom": [r"(?=secret)"]},
        )

        result = guard.evaluate("secret")

        assert result.action == GuardAction.WARN
        assert result.transformed_text is None

    def test_overlapping_categories_keep_both_labels(self):
        """Text matched by two categories carries both in its marker."""
        guard = SensitiveTopic(
            action="redact",
            categories=set(),
            custom_categories={"one": [r"bomb"], "two": [r"bomb attack"]},
        )

        result = guard.evaluate("bomb attack")

        assert result.transformed_text == "[REDACTED:one, two]"
