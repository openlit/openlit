"""Hides secrets and personal data in what is recorded.

Only telemetry changes: calls to models and tools are never touched. The patterns
are shared with the other SDKs, see ``sdk/shared``.
"""

import dataclasses
import json
import logging
import re
from collections.abc import Mapping, Sequence
from importlib import resources
from typing import Any

logger = logging.getLogger(__name__)

# Identifiers, not text: hiding them would break up traces and dashboards.
_IDENTIFIERS = (".id", ".name", ".model", ".version", ".version_hash", ".address")
_SHORTEST = 6
# Patterns that cannot match text without a digit in it, which most text is.
_NEED_DIGITS = {"phone-us", "ssn", "credit-card", "ipv4"}
_DIGITS = "0123456789"


class Redactor:
    """Replaces every match with ``[REDACTED:<label>]``."""

    def __init__(self, extra: Mapping[str, str] | None = None) -> None:
        shared = json.loads(
            resources.files("openlit").joinpath("redaction.json").read_text("utf-8")
        )
        self._secret_keys = tuple(shared["secretKeys"])
        self._patterns = [
            (
                item["label"],
                re.compile(item["regex"], _flags(item)),
                _DIGITS
                if item["label"] in _NEED_DIGITS
                else _lower(item.get("needles")),
            )
            for item in shared["patterns"]
        ]
        for label, pattern in (extra or {}).items():
            try:
                self._patterns.append((label, re.compile(pattern), None))
            except re.error as error:
                logger.error("Ignoring redaction pattern %r: %s", label, error)

    def text(self, text: str) -> str:
        """Redact one string."""
        if len(text) < _SHORTEST:
            return text
        # Looking for a fixed piece of a pattern first is what makes this fast.
        lowered = text.lower()
        found = [
            (match.start(), -match.end(), order, label)
            for order, (label, pattern, needles) in enumerate(self._patterns)
            if needles is None or any(needle in lowered for needle in needles)
            for match in pattern.finditer(text)
            if match.end() > match.start()
        ]
        if not found:
            return text
        # Matches can overlap. Join those first, so that no tail of one is left.
        spans: list[list[Any]] = []
        for start, negative_end, _, label in sorted(found):
            if spans and start < spans[-1][1]:
                spans[-1][1] = max(spans[-1][1], -negative_end)
            else:
                spans.append([start, -negative_end, label])
        pieces, cursor = [], 0
        for start, end, label in spans:
            pieces += [text[cursor:start], f"[REDACTED:{label}]"]
            cursor = end
        return "".join([*pieces, text[cursor:]])

    def value(self, value: Any) -> Any:
        """Redact the text anywhere inside a value, keeping its shape."""
        if isinstance(value, str):
            return self.text(value)
        # First, as the message types of util-genai are mappings too.
        if dataclasses.is_dataclass(value) and not isinstance(value, type):
            return dataclasses.replace(value, **self._fields(value))
        if isinstance(value, Mapping):
            is_part = "type" in value
            if is_part and value["type"] == "blob":
                return value
            return {
                self.text(key) if isinstance(key, str) else key: item
                if is_part and key in ("type", "id")
                else "[REDACTED:secret]"
                if item and self._is_secret(key)
                else self.value(item)
                for key, item in value.items()
            }
        if isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
            return [self.value(item) for item in value]
        if isinstance(value, int) and not isinstance(value, bool):
            text = str(value)
            redacted = self.text(text)
            return value if redacted == text else redacted
        return value

    def _fields(self, value: Any) -> dict[str, Any]:
        if getattr(value, "type", None) == "blob":
            return {}
        names = [f.name for f in dataclasses.fields(value) if f.init]
        return {
            name: self.value(getattr(value, name))
            for name in names
            if name not in ("type", "id")
        }

    def attributes(self, attributes: Mapping[str, Any]) -> dict[str, Any]:
        """Return the attributes that need to change, with their new values."""
        changed = {}
        for key, value in attributes.items():
            if isinstance(value, (bool, int, float)) or key.endswith(_IDENTIFIERS):
                continue
            redacted = self.value(self._hide_secrets_in_json(value))
            if redacted != (list(value) if isinstance(value, tuple) else value):
                changed[key] = redacted
        return changed

    def _hide_secrets_in_json(self, value: Any) -> Any:
        """Hide what is under a secret key, where the attribute is JSON text.

        The rest is left to the patterns, which find what they do in any text.
        """
        if not isinstance(value, str) or not value.lstrip().startswith(("{", "[")):
            return value
        try:
            content = json.loads(value)
            hidden = self._hide_secrets(content)
        except (ValueError, RecursionError):
            return value  # Text that only looks like JSON.
        if hidden == content:
            return value
        # Characters stay escaped if they were.
        return json.dumps(hidden, ensure_ascii=value.isascii(), separators=(",", ":"))

    def _hide_secrets(self, value: Any) -> Any:
        if isinstance(value, dict):
            return {
                key: "[REDACTED:secret]"
                if item and self._is_secret(key)
                else self._hide_secrets(item)
                for key, item in value.items()
            }
        if isinstance(value, list):
            return [self._hide_secrets(item) for item in value]
        return value

    def _is_secret(self, key: Any) -> bool:
        name = str(key).lower().replace("_", "").replace("-", "")
        return name == "token" or name.endswith(self._secret_keys)


def _lower(needles: list[str] | None) -> list[str] | None:
    return needles and [needle.lower() for needle in needles]


def _flags(item: Mapping[str, Any]) -> int:
    # ASCII, so that \d and \s mean what they do in the other SDKs.
    return re.ASCII | (re.IGNORECASE if item.get("ignoreCase") else 0)
