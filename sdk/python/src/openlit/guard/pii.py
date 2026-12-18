"""
PII & secret detection guard.

Uses ~25 high-confidence regex patterns for API keys, PII, and secrets.
Runs locally in <1 ms.  Supports ``redact``, ``deny``, and ``warn`` actions.
Phases: preflight + postflight.
"""

from __future__ import annotations

import re
from typing import Dict, List, Optional, Tuple

from openlit.guard._base import Guard, GuardAction, GuardPhase, GuardResult

# Each pattern is (label, compiled_regex).  Labels are used in
# ``[REDACTED:<label>]`` placeholders and in ``GuardResult.classification``.
_PATTERNS: List[Tuple[str, re.Pattern]] = []


def _p(label: str, pattern: str, flags: int = 0) -> None:
    _PATTERNS.append((label, re.compile(pattern, flags)))


# ---- API keys / tokens ----
_p("openai-api-key", r"sk-(?:proj-)?[A-Za-z0-9_-]{20,}")
_p("anthropic-api-key", r"sk-ant-[A-Za-z0-9_-]{20,}")
_p("aws-access-key", r"(?<![A-Za-z0-9/+=])AKIA[0-9A-Z]{16}(?![A-Za-z0-9/+=])")
_p("gcp-api-key", r"(?<![0-9A-Za-z_-])AIza[0-9A-Za-z_-]{35}[0-9A-Za-z_-]*")
_p("github-token", r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,}")
_p("github-fine-grained", r"github_pat_[A-Za-z0-9_]{22,}")
_p("stripe-key", r"(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{24,}")
_p("slack-token", r"xox[bpoas]-[A-Za-z0-9-]{10,}")
_p(
    "slack-webhook",
    r"https://hooks\.slack\.com/services/T[A-Za-z0-9]+/B[A-Za-z0-9]+/[A-Za-z0-9]+",
)
_p("twilio-api-key", r"(?<![0-9A-Za-z])SK[0-9a-fA-F]{32}[0-9A-Za-z]*")
_p(
    "sendgrid-api-key",
    r"(?<![A-Za-z0-9_-])SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}[A-Za-z0-9_-]*",
)
_p("mailgun-api-key", r"(?<![0-9A-Za-z])key-[0-9a-zA-Z]{32}[0-9A-Za-z]*")
_p(
    "azure-key", r"(?<![0-9A-Za-z])[0-9a-f]{32}[0-9A-Za-z]*"
)  # very generic; kept short to reduce FPs
_p("heroku-api-key", r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")

# ---- PII ----
_p("email", r"[a-zA-Z0-9_.+-]+@(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}")
_p(
    "phone-us",
    r"(?<![\dA-Za-z])(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}"
    r"(?:\s?(?:x|ext\.?|extension|#)\s?\d{1,6})?(?![\dA-Za-z])",
)
_p("ssn", r"(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)")
_p(
    "credit-card",
    r"(?<!\d)(?:"
    r"(?:4\d{3}|5[1-5]\d{2}|6(?:011|5\d{2}))[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}"
    r"|3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5}"  # American Express: 15 digits, 4-6-5
    r")(?!\d)",
)
_p(
    "ipv4",
    r"(?<!\d)(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}(?!\d)",
)

# ---- Secrets / credentials ----
_p("bearer-token", r"Bearer\s+[A-Za-z0-9_\-.~+/]+=*", re.IGNORECASE)
_p("basic-auth", r"Basic\s+[A-Za-z0-9+/]+=*", re.IGNORECASE)
# The whole block or, if it is cut off, the armor headers and base64 lines after
# BEGIN; the last one can be short.  Lines may carry a diff or quote prefix.
_p(
    "private-key",
    r"-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----"
    r"(?:(?:(?!-----(?:BEGIN|END) )[\s\S])*"
    r"-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----"
    r"|(?:(?:\s|\\[rn])+(?:[-+>|#][ \t]*)?"
    r"(?:(?:Proc-Type|DEK-Info|Version|Comment): [^\r\n\\]*"
    r"|[A-Za-z0-9+/=]{20,}))*"
    r"(?:(?<=[A-Za-z0-9+/=]{20})(?:\r?\n|(?:\\r)?\\n)(?:[-+>|#][ \t]*)?"
    r"[A-Za-z0-9+/]{1,19}={0,2}(?=[ \t]*(?:[\r\n\\\"'`]|\Z)))?)",
)
_p("connection-string", r"(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp)://\S+")
_p("env-secret", r"(?i)(?:password|secret|token|api_key|apikey)\s*[=:]\s*\S+")


class PII(Guard):
    """
    Detects PII and secrets using high-confidence regex patterns.

    Parameters
    ----------
    action : str
        ``"redact"`` (replace matches with ``[REDACTED:label]``),
        ``"deny"`` (block entirely), or ``"warn"`` (emit event only).
    custom_patterns : dict, optional
        Extra ``{label: regex_string}`` patterns to add.
    """

    name = "pii"
    phases = (GuardPhase.PREFLIGHT, GuardPhase.POSTFLIGHT)

    def __init__(
        self,
        action: str = "redact",
        custom_patterns: Optional[Dict[str, str]] = None,
        **kwargs,
    ):
        super().__init__(action=action, **kwargs)
        self._extra: List[Tuple[str, re.Pattern]] = []
        if custom_patterns:
            for label, pat in custom_patterns.items():
                self._extra.append((label, re.compile(pat)))

    def evaluate(self, text: str) -> GuardResult:
        all_patterns = _PATTERNS + self._extra
        matches: List[Tuple[str, re.Match]] = []

        for label, pattern in all_patterns:
            for m in pattern.finditer(text):
                matches.append((label, m))

        if not matches:
            return GuardResult(guard_name=self.name)

        labels = sorted({label for label, _ in matches})
        classification = ", ".join(labels)
        best_score = min(1.0, len(matches) * 0.2 + 0.5)

        transformed: Optional[str] = None
        if self._action == GuardAction.REDACT:
            # Patterns can match overlapping spans of the same text.  Every
            # span's offsets refer to the original string, so replacing them
            # one at a time lets an earlier replacement resize the string out
            # from under a later one -- the later slice then stops short and
            # leaves the tail of the value in the output.  Merge overlapping
            # spans first so each replacement covers a region no other touches.
            ordered = sorted(
                enumerate(matches),
                key=lambda x: (x[1][1].start(), -x[1][1].end(), -x[0]),
            )
            spans: List[Tuple[str, int, int]] = []
            for _, (label, m) in ordered:
                if spans and m.start() < spans[-1][2]:
                    prev_label, prev_start, prev_end = spans[-1]
                    spans[-1] = (prev_label, prev_start, max(prev_end, m.end()))
                else:
                    spans.append((label, m.start(), m.end()))
            # Spans are sorted and merged, so one pass over the original text
            # avoids rebuilding the whole string for every match.
            pieces: List[str] = []
            cursor = 0
            for label, start, end in spans:
                pieces.append(text[cursor:start])
                pieces.append(f"[REDACTED:{label}]")
                cursor = end
            pieces.append(text[cursor:])
            transformed = "".join(pieces)

        return GuardResult(
            action=self._action,
            score=round(best_score, 2),
            guard_name=self.name,
            classification=classification,
            explanation=f"Detected {len(matches)} PII/secret match(es): {classification}",
            transformed_text=transformed,
        )
