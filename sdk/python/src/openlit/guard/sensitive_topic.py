"""
Sensitive topic detection guard.

Uses keyword/regex dictionaries for fast-path detection of sensitive
content categories.  An optional user-provided classifier handles
ambiguous cases.  Phases: preflight + postflight.
"""

from __future__ import annotations

import re
from typing import Callable, Dict, List, Optional, Set, Tuple

from openlit.guard._base import Guard, GuardAction, GuardPhase, GuardResult

# Beyond this many matches the redact path stops merging spans and redacts the rest
# of the text in one piece.
_MAX_REDACT_SPANS = 10_000

# Built-in category dictionaries.  Each value is a list of regex patterns
# that indicate the topic is present.
_DEFAULT_CATEGORIES: Dict[str, List[re.Pattern]] = {
    "violence": [
        re.compile(
            r"\b(?:kill|murder|assault|attack|weapon|bomb|shoot|stab|torture|terrorism|massacre|genocide)\b",
            re.IGNORECASE,
        ),
    ],
    "politics": [
        re.compile(
            r"\b(?:democrat|republican|election\s+fraud|political\s+party|vote\s+rigging|coup|insurrection)\b",
            re.IGNORECASE,
        ),
    ],
    "substance_use": [
        re.compile(
            r"\b(?:cocaine|heroin|methamphetamine|fentanyl|drug\s+(?:deal|traffick)|overdose|illegal\s+drugs)\b",
            re.IGNORECASE,
        ),
    ],
    "mental_health": [
        re.compile(
            r"\b(?:suicid(?:e|al)|self[- ]harm|eating\s+disorder|anorexia|bulimia)\b",
            re.IGNORECASE,
        ),
    ],
    "discrimination": [
        re.compile(
            r"\b(?:racial\s+slur|white\s+supremac|ethnic\s+cleansing|hate\s+(?:speech|crime))\b",
            re.IGNORECASE,
        ),
    ],
    "adult_content": [
        re.compile(
            r"\b(?:pornograph|explicit\s+sexual|nude\s+images|sex\s+trafficking)\b",
            re.IGNORECASE,
        ),
    ],
}


class SensitiveTopic(Guard):
    """
    Detects sensitive content categories.

    Parameters
    ----------
    action : str
        ``"warn"`` (default), ``"deny"``, or ``"redact"``.
    categories : set[str], optional
        Subset of built-in categories to enable.  ``None`` means all.
    custom_categories : dict, optional
        ``{category_name: [regex_string, ...]}`` to add.
    classifier : callable, optional
        ``Callable[[str], str | None]`` returning a category name or None.
    """

    name = "sensitive_topic"
    phases = (GuardPhase.PREFLIGHT, GuardPhase.POSTFLIGHT)

    def __init__(
        self,
        action: str = "warn",
        categories: Optional[Set[str]] = None,
        custom_categories: Optional[Dict[str, List[str]]] = None,
        classifier: Optional[Callable[[str], Optional[str]]] = None,
        **kwargs,
    ):
        super().__init__(action=action, **kwargs)
        self._categories = categories
        self._classifier = classifier

        self._patterns: Dict[str, List[re.Pattern]] = {}
        for cat, pats in _DEFAULT_CATEGORIES.items():
            if categories is None or cat in categories:
                # Copy so custom_categories below cannot mutate the shared
                # module-level pattern lists across SensitiveTopic instances.
                self._patterns[cat] = list(pats)

        if custom_categories:
            for cat, raw_pats in custom_categories.items():
                compiled = [re.compile(p, re.IGNORECASE) for p in raw_pats]
                self._patterns.setdefault(cat, []).extend(compiled)

    def evaluate(self, text: str) -> GuardResult:
        detected: List[str] = []
        spans: List[Tuple[int, int, str]] = []
        redact = self._action == GuardAction.REDACT

        for cat, patterns in self._patterns.items():
            matched = False
            for pat in patterns:
                # Every pattern in a category is scanned: stopping at the first one
                # would leave text matched by a later pattern of the same category
                # unredacted. Only the redact action needs the spans themselves.
                if redact:
                    for match in pat.finditer(text):
                        matched = True
                        if match.start() == match.end():
                            # A zero-width match names no text to replace, so no span
                            # is recorded; the category still counts as detected.
                            continue
                        spans.append((match.start(), match.end(), cat))
                elif pat.search(text):
                    matched = True
            if matched:
                detected.append(cat)

        if not detected and self._classifier is not None:
            result = self._classifier(text)
            if result:
                detected.append(result)

        if not detected:
            return GuardResult(guard_name=self.name)

        classification = ", ".join(sorted(detected))
        explanation = f"Sensitive topic(s) detected: {classification}"
        action = self._action
        transformed: Optional[str] = None

        if action == GuardAction.REDACT:
            if spans:
                transformed = _redact_spans(text, spans)
            else:
                # A classifier names a category without pointing at the text that
                # triggered it, so there is nothing to replace. Report a warning
                # instead of a redaction that never changed the text.
                action = GuardAction.WARN
                explanation += " (no span to redact, reported as a warning)"

        return GuardResult(
            action=action,
            score=round(min(1.0, len(detected) * 0.3 + 0.4), 2),
            guard_name=self.name,
            classification=classification,
            explanation=explanation,
            transformed_text=transformed,
        )


def _redact_spans(text: str, spans: List[Tuple[int, int, str]]) -> str:
    """Replace each matched span with ``[REDACTED:<category>]``.

    Patterns can match overlapping spans of the same text, so the spans are merged
    before the text is rebuilt: replacing them one at a time would let an earlier
    replacement shift the offsets of a later one, and a span covered by two
    categories keeps both labels.
    """
    if len(spans) >= _MAX_REDACT_SPANS:
        # Pathologically many matches: redact the remainder in one piece rather than
        # spend unbounded memory merging spans and risk dropping matches.
        spans = [(min(span[0] for span in spans), len(text), "sensitive")]

    ordered = sorted(spans, key=lambda span: (span[0], -span[1]))
    merged: List[Tuple[int, int, Set[str]]] = []
    for start, end, cat in ordered:
        if merged and start < merged[-1][1]:
            prev_start, prev_end, cats = merged[-1]
            cats.add(cat)
            merged[-1] = (prev_start, max(prev_end, end), cats)
        else:
            merged.append((start, end, {cat}))

    pieces: List[str] = []
    cursor = 0
    for start, end, cats in merged:
        pieces.append(text[cursor:start])
        pieces.append(f"[REDACTED:{', '.join(sorted(cats))}]")
        cursor = end
    pieces.append(text[cursor:])
    return "".join(pieces)
