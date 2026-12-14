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


def _redact_spans(text: str, spans: List[Tuple[int, int]]) -> str:
    """Replace each matched span with the redaction marker."""
    pieces: List[str] = []
    cursor = 0
    for start, end in sorted(spans):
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
        ``"deny"``, ``"warn"``, or ``"redact"``.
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
            matched = False
            spans: List[Tuple[int, int]] = []
            if self._action == GuardAction.REDACT:
                # The redact action needs the matches themselves, not just a
                # yes/no answer: every match has to be replaced in the text the
                # caller sends on. A zero-width match names no text, so it counts
                # as a detection but contributes no span.
                for match in self._pattern.finditer(text):
                    matched = True
                    if match.end() > match.start():
                        spans.append(match.span())
            else:
                matched = self._pattern.search(text) is not None

            if matched:
                action = self._action
                transformed: Optional[str] = None
                if action == GuardAction.REDACT:
                    if spans:
                        transformed = _redact_spans(text, spans)
                    else:
                        # Nothing to replace: report a warning rather than a
                        # redaction that leaves the input untouched.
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
