"""
Custom guard -- user-defined regex or callable.
"""

from __future__ import annotations

import re
from typing import Callable, List, Optional, Tuple

from openlit.guard._base import (
    Guard,
    GuardAction,
    GuardConfigError,
    GuardPhase,
    GuardResult,
)

# Marker written in place of every match when the action is ``redact``.
_REDACTION_MARKER = "[REDACTED:custom]"

# Beyond this many matches the redact path stops tracking individual spans and
# replaces the rest of the text in one piece, so a pathological input cannot
# exhaust memory and make the pipeline fall back to the original text.
_MAX_REDACT_SPANS = 10_000


def _redaction_spans(pattern: re.Pattern, text: str) -> List[Tuple[int, int]]:
    """Return the spans of ``text`` a redact action should replace.

    A zero-width match names a position rather than text. When the pattern
    supplies a non-empty capture group, that group is the text to replace, so
    ``(?=(secret-\\d+))`` still redacts. A bare lookahead names nothing and
    contributes no span.
    """
    spans: List[Tuple[int, int]] = []
    for match in pattern.finditer(text):
        start, end = match.span()
        if start == end:
            for index in range(1, pattern.groups + 1):
                group_start, group_end = match.span(index)
                if group_end > group_start:
                    start, end = group_start, group_end
                    break
        if end > start:
            if len(spans) >= _MAX_REDACT_SPANS:
                return [(spans[0][0], len(text))]
            spans.append((start, end))
    return spans


def _redact_spans(text: str, spans: List[Tuple[int, int]]) -> str:
    """Replace each span with the redaction marker.

    Capture-group spans taken from a lookahead can overlap each other, so a span
    that starts inside the previous one is folded into it.
    """
    pieces: List[str] = []
    cursor = 0
    for start, end in sorted(spans):
        start = max(start, cursor)
        if end <= start:
            continue
        pieces.append(text[cursor:start])
        pieces.append(_REDACTION_MARKER)
        cursor = end
    pieces.append(text[cursor:])
    return "".join(pieces)


class Custom(Guard):
    """
    A user-defined guard backed by a regex pattern and/or a callable.

    Parameters
    ----------
    action : str
        ``"deny"``, ``"warn"``, or ``"redact"``. ``redact`` replaces every match
        with ``[REDACTED:custom]``, so the pattern has to match text: a pattern
        that only names a position, such as a bare ``(?=...)``, has nothing to
        replace and reports a warning instead.
    pattern : str, optional
        A regex pattern.  If it matches, the guard triggers.
    callable : callable, optional
        ``Callable[[str], GuardResult]`` for arbitrary logic.
    phases : list[str], optional
        ``["preflight"]``, ``["postflight"]``, or both (default).
    """

    name = "custom"

    def __init__(
        self,
        action: str = "deny",
        pattern: Optional[str] = None,
        callable: Optional[Callable[[str], GuardResult]] = None,  # pylint: disable=redefined-builtin
        phases: Optional[List[str]] = None,
        **kwargs,
    ):
        super().__init__(action=action, **kwargs)

        if pattern is None and callable is None:
            raise GuardConfigError(
                "Custom guard needs at least 'pattern' or 'callable'"
            )

        self._pattern: Optional[re.Pattern] = re.compile(pattern) if pattern else None
        self._callable = callable

        if phases:
            self.phases = tuple(GuardPhase(p) for p in phases)
        else:
            self.phases = (GuardPhase.PREFLIGHT, GuardPhase.POSTFLIGHT)

    def evaluate(self, text: str) -> GuardResult:
        if self._pattern:
            spans: List[Tuple[int, int]] = []
            if self._action == GuardAction.REDACT:
                # The redact action needs the matched text, not just a yes/no
                # answer: every match has to be replaced in the text the caller
                # sends on.
                spans = _redaction_spans(self._pattern, text)
                matched = bool(spans) or self._pattern.search(text) is not None
            else:
                matched = self._pattern.search(text) is not None

            if matched:
                action = self._action
                transformed: Optional[str] = None
                if action == GuardAction.REDACT:
                    if spans:
                        transformed = _redact_spans(text, spans)
                    else:
                        # The pattern named no text, so there is nothing to
                        # replace: report a warning rather than a redaction that
                        # would leave the input untouched.
                        action = GuardAction.WARN
                # Report only the guard name, never the matched substring: a
                # Custom guard is commonly configured to detect secret-shaped
                # strings, and the explanation is exported verbatim to OTel span
                # events (regardless of capture_message_content), which would
                # leak the matched secret into telemetry.
                return GuardResult(
                    action=action,
                    score=1.0,
                    guard_name=self.name,
                    classification="pattern_match",
                    explanation=f"Custom guard '{self.name}' pattern matched.",
                    transformed_text=transformed,
                )

        if self._callable is not None:
            return self._callable(text)

        return GuardResult(guard_name=self.name)
