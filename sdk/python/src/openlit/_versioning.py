"""Fingerprints an agent's definition, so a change to it shows up as a new version."""

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from functools import lru_cache
from typing import Any


def agent_version_hash(
    *,
    system_instructions: Any = None,
    tool_definitions: Any = None,
    model: str | None = None,
    provider: str | None = None,
    temperature: float | None = None,
    top_p: float | None = None,
    max_tokens: int | None = None,
) -> str:
    """Hash the parts of an agent that change how it behaves.

    Must match ``fingerprint()`` in ``src/client/src/lib/platform/agents/
    snapshot.ts`` and the TypeScript SDK, so all three agree on a version.
    """
    return _digest(
        repr(system_instructions) if system_instructions else "",
        repr(tool_definitions) if tool_definitions else "",
        model or "",
        provider or "",
        _round(temperature),
        _round(top_p),
        None if max_tokens is None else int(max_tokens),
        inputs=_Inputs((system_instructions, tool_definitions)),
    )


class _Inputs(tuple):
    """Carries the originals past ``lru_cache``: the reprs already identify them."""

    def __eq__(self, other: object) -> bool:
        return isinstance(other, _Inputs)

    def __hash__(self) -> int:
        return 0


@lru_cache(maxsize=256)
def _digest(
    _system, _tools, model, provider, temperature, top_p, max_tokens, *, inputs
) -> str:
    system_instructions, tool_definitions = inputs
    payload = {
        "sp": " ".join(_system_text(system_instructions).split()),
        "tools": sorted(
            (
                {"n": tool["name"], "s": _plain(_schema(tool))}
                for tool in tool_definitions or ()
                if isinstance(tool, Mapping) and tool.get("name")
            ),
            key=lambda tool: tool["n"],
        ),
        "model": model,
        "cfg": {
            "temperature": temperature,
            "top_p": top_p,
            "max_tokens": max_tokens,
            "provider": provider,
        },
    }
    encoded = json.dumps(
        payload, separators=(",", ":"), ensure_ascii=False, sort_keys=True
    )
    return hashlib.sha1(encoded.encode(), usedforsecurity=False).hexdigest()[:16]


def _schema(tool: Mapping[str, Any]) -> Any:
    for key in ("parameters", "input_schema", "schema"):
        if tool.get(key) is not None:
            return tool[key]
    return None


def _system_text(value: Any) -> str:
    if not value:
        return ""
    if isinstance(value, str):
        return value
    # Key order is part of the hash: type, content, then the rest by name.
    parts = [
        _plain(dict(sorted(part.items(), key=_part_key)))
        if isinstance(part, Mapping)
        else _plain(part)
        for part in value
    ]
    return json.dumps(parts, separators=(",", ":"), ensure_ascii=False)


def _part_key(item: tuple[str, Any]) -> tuple[int, str]:
    return ({"type": 0, "content": 1}.get(item[0], 2), item[0])


def _plain(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {str(k): _plain(v) for k, v in value.items()}
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [_plain(v) for v in value]
    if isinstance(value, float) and value.is_integer():
        return int(value)  # JavaScript has no 1.0, so its JSON says 1
    return (
        value if isinstance(value, (str, int, float, bool, type(None))) else str(value)
    )


def _round(value: Any) -> int | float | None:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(number):
        return None
    # Match JavaScript's Math.round at half-steps (Python round ties to even).
    scaled = number * 1000
    lower = math.floor(scaled)
    number = (lower + int(scaled - lower >= 0.5)) / 1000
    return int(number) if number == int(number) else number
