"""Estimates token counts for the calls whose provider gives none.

Every kind of character has a weight, fitted to what the tokenizers of OpenAI and
Anthropic make of it. ``sdk/shared/tokens.json`` has them, for all SDKs.
"""

import json
import re
from collections.abc import Iterable
from functools import cache
from importlib import resources
from math import floor
from typing import Any

from openlit._chat import get


@cache
def _data() -> tuple[list[re.Pattern], list[dict[str, Any]]]:
    data = json.loads(
        resources.files("openlit").joinpath("tokens.json").read_text("utf-8")
    )
    models = [{**m, "match": re.compile(m["match"])} for m in data["models"]]
    return [re.compile(kind) for kind in data["characters"].values()], models


def estimate(
    model: str | None,
    given: Any,
    said: Any,
    instructions: Any = None,
    tools: Any = None,
) -> tuple[int, int] | None:
    """Return the tokens of a request and its answer, if both are known text."""
    given, said, instructions, tools = map(_items, (given, said, instructions, tools))
    asked = [part for message in given for part in _items(get(message, "parts"))]
    answered = [part for message in said for part in _items(get(message, "parts"))]
    texts = [_text(part) for part in (*instructions, *asked, *answered)]
    # Images and sound have tokens that no text tells.
    if not asked or not any(map(_text, answered)) or None in texts:
        return None
    kinds, models = _data()
    name = (model or "").lower()
    size = next(m for m in models if m["match"].search(name))

    def count(values: Iterable[Any]) -> float:
        text = "\n".join(filter(None, values))
        weights = zip(kinds, size["weights"], strict=True)
        return sum(len(kind.findall(text)) * weight for kind, weight in weights)

    def parts(values: list[Any]) -> float:
        calls = sum(str(get(part, "type")).startswith("tool_call") for part in values)
        return count(map(_text, values)) + calls * size["toolCall"]

    messages = len(given) + bool(instructions)
    asked_tokens = size["request"] + messages * size["message"] + parts(asked)
    asked_tokens += parts(instructions)
    if tools:
        described = (
            _json(value)
            for tool in tools
            for value in (
                get(tool, "name"),
                get(tool, "description"),
                get(tool, "parameters"),
            )
        )
        asked_tokens += size["tools"] + count(described) * size["toolText"]
    calls = sum(get(part, "type") == "tool_call" for part in answered)
    answer_tokens = parts(answered) + max(calls - 1, 0) * size["parallelCall"]
    return floor(asked_tokens + 0.5), floor(answer_tokens + 0.5)


def _items(value: Any) -> list[Any]:
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            return []
    return list(value) if isinstance(value, list | tuple) else []


def _text(part: Any) -> str | None:
    """Return the text of a message part, or None if it is something else."""
    kind = get(part, "type")
    if kind == "tool_call":
        return f"{get(part, 'name') or ''}\n{_json(get(part, 'arguments'))}"
    if kind == "tool_call_response":
        return _json(get(part, "response"))
    content = get(part, "content")
    return content if isinstance(content, str) and kind != "blob" else None


def _json(value: Any) -> str:
    if value is None or isinstance(value, str):
        return value or ""
    return json.dumps(value, default=str, ensure_ascii=False, separators=(",", ":"))
