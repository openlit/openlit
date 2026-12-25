"""
Schema validation guard for structured LLM outputs.

Validates that model output is valid JSON and/or conforms to a JSON schema.
Phases: postflight only.
"""

from __future__ import annotations

import json
from decimal import Decimal
from typing import Any, Dict, NoReturn, Optional

from openlit.guard._base import (
    Guard,
    GuardAction,
    GuardConfigError,
    GuardPhase,
    GuardResult,
)


def _reject_json_constant(value: str) -> NoReturn:
    """Reject Python's non-standard numeric extensions to JSON."""
    raise ValueError(f"Invalid JSON constant: {value}")


def _validate_json_schema(
    data: Any, schema: Dict[str, Any], path: str = ""
) -> Optional[str]:
    """Minimal recursive JSON schema validator (type, required, properties).

    ``type`` may be a single name or a list of names, such as
    ``["string", "null"]`` for a nullable field.
    """
    schema_type = schema.get("type")
    types = schema_type if isinstance(schema_type, list) else [schema_type]
    if schema_type:
        type_map = {
            "object": dict,
            "array": list,
            "string": str,
            "number": (int, float, Decimal),
            "integer": int,
            "boolean": bool,
            "null": type(None),
        }

        # Unknown or non-string names are ignored. When none are known, the type
        # is not checked, as for a single unknown type.
        known = [name for name in types if isinstance(name, str) and name in type_map]

        def matches(name: str) -> bool:
            # In Python, bool is a subclass of int, but JSON Schema treats booleans
            # as a separate primitive type from numbers.
            if name in ("integer", "number") and isinstance(data, bool):
                return False
            if name == "integer" and isinstance(data, (float, Decimal)):
                if isinstance(data, Decimal):
                    return data.is_finite() and data == data.to_integral_value()
                return data.is_integer()
            return isinstance(data, type_map[name])

        if known and not any(matches(name) for name in known):
            return (
                f"Expected {' or '.join(known)} at {path or 'root'}, "
                f"got {type(data).__name__}"
            )

    # JSON Schema applies the object and array keywords to any value of the matching
    # shape, whether or not the schema also names that type. A schema written as
    # ``{"properties": ..., "required": [...]}`` with no ``type`` is still an object
    # schema, so gating these checks on the declared type let such a schema pass
    # anything through.
    if isinstance(data, dict) and (
        "object" in types or "properties" in schema or "required" in schema
    ):
        # A keyword with an unexpected shape is skipped rather than raising: the guard
        # reports on the model's output, and a malformed schema must not turn that into
        # an exception for the caller.
        required = schema.get("required")
        if isinstance(required, list):
            for field_name in required:
                if field_name not in data:
                    return f"Missing required field '{field_name}' at {path or 'root'}"

        properties = schema.get("properties")
        if isinstance(properties, dict):
            for prop_name, prop_schema in properties.items():
                if prop_name in data and isinstance(prop_schema, dict):
                    err = _validate_json_schema(
                        data[prop_name], prop_schema, f"{path}.{prop_name}"
                    )
                    if err:
                        return err

    if isinstance(data, list) and ("array" in types or "items" in schema):
        items_schema = schema.get("items")
        if isinstance(items_schema, list):
            additional_items = schema.get("additionalItems", True)
            for i, item in enumerate(data):
                if i < len(items_schema):
                    item_schema = items_schema[i]
                    if item_schema is False:
                        return f"Value not allowed at {path}[{i}]"
                    if not isinstance(item_schema, dict):
                        continue
                elif additional_items is False:
                    return f"Additional item not allowed at {path}[{i}]"
                elif isinstance(additional_items, dict):
                    item_schema = additional_items
                else:
                    continue
                err = _validate_json_schema(item, item_schema, f"{path}[{i}]")
                if err:
                    return err
        elif items_schema is False:
            if data:
                return f"Value not allowed at {path}[0]"
        elif isinstance(items_schema, dict) and items_schema:
            for i, item in enumerate(data):
                err = _validate_json_schema(item, items_schema, f"{path}[{i}]")
                if err:
                    return err

    return None


class Schema(Guard):
    """
    Validates that model output is valid JSON and optionally matches a schema.

    Unquoted NaN and Infinity constants are rejected; quoted strings are allowed.

    Parameters
    ----------
    action : str
        ``"deny"`` (default) or ``"warn"``.
    json_mode : bool
        If ``True``, just verify the output is parseable JSON.
    schema : dict, optional
        A JSON-schema-like dict to validate against.
        Integer schemas accept numbers with no fractional part, including ``1.0``.
    """

    name = "schema"
    phases = (GuardPhase.POSTFLIGHT,)

    def __init__(
        self,
        action: str = "deny",
        json_mode: bool = False,
        schema: Optional[Dict[str, Any]] = None,
        **kwargs,
    ):
        super().__init__(action=action, **kwargs)
        if self._action == GuardAction.REDACT:
            raise GuardConfigError(
                "Schema does not support action='redact'; use 'deny' or 'warn'."
            )
        self._json_mode = json_mode
        self._schema = schema

    def evaluate(self, text: str) -> GuardResult:
        stripped = text.strip()

        try:
            parsed = json.loads(
                stripped, parse_float=Decimal, parse_constant=_reject_json_constant
            )
        except (json.JSONDecodeError, ValueError) as exc:
            return GuardResult(
                action=self._action,
                score=1.0,
                guard_name=self.name,
                classification="invalid_json",
                explanation=f"Output is not valid JSON: {exc}",
            )

        if self._json_mode:
            return GuardResult(guard_name=self.name)

        if self._schema:
            err = _validate_json_schema(parsed, self._schema)
            if err:
                return GuardResult(
                    action=self._action,
                    score=0.9,
                    guard_name=self.name,
                    classification="schema_mismatch",
                    explanation=err,
                )

        return GuardResult(guard_name=self.name)
