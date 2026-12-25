"""Tests for JSON schema validation in the Schema guard."""

import pytest

from openlit.guard._base import GuardAction
from openlit.guard._pipeline import Pipeline
from openlit.guard.schema import Schema


@pytest.mark.parametrize("schema_type", ["integer", "number"])
@pytest.mark.parametrize("value", ["true", "false"])
def test_numeric_schema_rejects_boolean(schema_type, value):
    """JSON booleans must not satisfy integer or number schemas."""
    result = Schema(schema={"type": schema_type}).evaluate(value)

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"


@pytest.mark.parametrize("schema_type", ["integer", "number"])
@pytest.mark.parametrize("value", ["0", "1", "-2"])
def test_numeric_schema_accepts_numbers(schema_type, value):
    """Real numeric strings still pass numeric schemas."""
    result = Schema(schema={"type": schema_type}).evaluate(value)

    assert result.action == GuardAction.ALLOW


def test_boolean_schema_accepts_boolean():
    """Boolean schemas keep accepting booleans."""
    result = Schema(schema={"type": "boolean"}).evaluate("true")

    assert result.action == GuardAction.ALLOW


# OpenAI strict structured outputs write an optional field as a union with null.
NULLABLE_SCHEMA = {
    "type": "object",
    "properties": {
        "name": {"type": "string"},
        "nickname": {"type": ["string", "null"]},
    },
    "required": ["name", "nickname"],
}


@pytest.mark.parametrize(
    "text", ['{"name": "Ada", "nickname": null}', '{"name": "Ada", "nickname": "A"}']
)
def test_type_list_accepts_any_listed_type(text):
    """A value matching any type in a list of types passes."""
    result = Schema(schema=NULLABLE_SCHEMA).evaluate(text)

    assert result.action == GuardAction.ALLOW


@pytest.mark.parametrize("value", ["42", "true", "[]"])
def test_type_list_rejects_other_types(value):
    """A value matching none of the listed types is denied, not raised."""
    text = f'{{"name": "Ada", "nickname": {value}}}'
    result = Schema(schema=NULLABLE_SCHEMA).evaluate(text)

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"
    assert "string or null at .nickname" in result.explanation


def test_type_list_still_rejects_boolean_for_numbers():
    """Booleans stay out of numeric types inside a list of types."""
    result = Schema(schema={"type": ["integer", "null"]}).evaluate("true")

    assert result.action == GuardAction.DENY


def test_type_list_checks_nested_objects_and_arrays():
    """Properties and items are still checked when the type is a list."""
    schema = {
        "type": ["object", "null"],
        "properties": {"tags": {"type": ["array", "null"], "items": {"type": "string"}}},
    }

    assert Schema(schema=schema).evaluate("null").action == GuardAction.ALLOW
    assert Schema(schema=schema).evaluate('{"tags": ["a"]}').action == GuardAction.ALLOW
    result = Schema(schema=schema).evaluate('{"tags": ["a", 1]}')
    assert result.action == GuardAction.DENY
    assert "at .tags[1]" in result.explanation


def test_pipeline_denies_type_list_mismatch_instead_of_failing_open():
    """With the default fail_open, the guard must deny rather than raise and allow."""
    result = Pipeline(guards=[Schema(schema=NULLABLE_SCHEMA)]).evaluate(
        '{"name": "Ada", "nickname": 42}', phase="postflight"
    )

    assert result.action == GuardAction.DENY


@pytest.mark.parametrize(
    "schema_type, value, action",
    [
        (["strng", "null"], "42", GuardAction.DENY),
        (["strng", "null"], "null", GuardAction.ALLOW),
        (["strng"], "42", GuardAction.ALLOW),
    ],
)
def test_type_list_ignores_unknown_names(schema_type, value, action):
    """Unknown names never match; with no known name left the type is not checked."""
    result = Schema(schema={"type": schema_type}).evaluate(value)

    assert result.action == action


@pytest.mark.parametrize(
    "value", ["1.0", "-2.0", "0.0", "-0.0", "1e1", "1e309", "-2e309", "0e-9999"]
)
def test_integer_schema_accepts_integral_numeric_representations(value):
    """A JSON Schema integer depends on the value, not its numeric spelling."""
    result = Schema(schema={"type": "integer"}).evaluate(value)

    assert result.action == GuardAction.ALLOW


@pytest.mark.parametrize(
    "value",
    [
        "1.5", "-2.25", '"1.0"', "true", "false", "null",
        "1e-9999", "-1e-9999", "1.0000000000000000000000000001",
        "9999999999999999.1",
    ],
)
def test_integer_schema_rejects_non_integer_values(value):
    """Fractional numbers and other JSON primitive types remain invalid."""
    result = Schema(schema={"type": "integer"}).evaluate(value)

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"


@pytest.mark.parametrize(
    "schema, output",
    [
        (
            {"type": "object", "properties": {"attempts": {"type": "integer"}}},
            '{"attempts": 1.0}',
        ),
        ({"type": "array", "items": {"type": "integer"}}, "[1.0, -2.0, 3]"),
    ],
)
def test_integer_representations_work_in_postflight_pipeline(schema, output):
    """Structured agent outputs should pass the same checks at nested paths."""
    result = Pipeline(guards=[Schema(schema=schema)], fail_open=False).evaluate(
        output, phase="postflight"
    )

    assert result.action == GuardAction.ALLOW


@pytest.mark.parametrize("value", ["1e-9999", "1.0000000000000000000000000001"])
@pytest.mark.parametrize("container", ["array", "object"])
def test_exact_fractional_values_are_denied_in_postflight_pipeline(value, container):
    """Parsing must preserve fractional values at every supported nested path."""
    if container == "array":
        schema = {"type": "array", "items": {"type": "integer"}}
        output = f"[{value}]"
    else:
        schema = {"type": "object", "properties": {"attempts": {"type": "integer"}}}
        output = f'{{"attempts": {value}}}'
    result = Pipeline(guards=[Schema(schema=schema)], fail_open=False).evaluate(
        output, phase="postflight"
    )
    assert result.action == GuardAction.DENY
    assert result.results[0].classification == "schema_mismatch"


@pytest.mark.parametrize("value", ["1e-9999", "1.0000000000000000000000000001", "1e309"])
def test_number_schema_accepts_exact_decimal_values(value):
    """Decimal parsing must keep ordinary number schemas compatible."""
    assert Schema(schema={"type": "number"}).evaluate(value).action == GuardAction.ALLOW


@pytest.mark.parametrize("schema_type", [["integer", "null"], ["number", "null"]])
@pytest.mark.parametrize("value", ["1.0", "1e309", "null"])
def test_nullable_numeric_types_accept_exact_numbers(schema_type, value):
    """Nullable numeric schemas retain exact-number and null acceptance."""
    result = Schema(schema={"type": schema_type}).evaluate(value)
    assert result.action == GuardAction.ALLOW


@pytest.mark.parametrize("value", ["1e-9999", "1.0000000000000000000000000001", "true"])
def test_nullable_integer_type_rejects_exact_fractional_values(value):
    """Nullable integers still reject fractions and booleans."""
    result = Schema(schema={"type": ["integer", "null"]}).evaluate(value)
    assert result.action == GuardAction.DENY


def test_json_mode_allows_parseable_json_even_on_schema_mismatch():
    """json_mode=True skips schema checks once output parses as JSON."""
    result = Schema(
        action="deny", json_mode=True, schema={"type": "integer"}
    ).evaluate('"hello"')

    assert result.action == GuardAction.ALLOW
    assert result.classification == ""


def test_json_mode_still_denies_invalid_json():
    """json_mode=True still rejects output that is not parseable JSON."""
    result = Schema(
        action="deny", json_mode=True, schema={"type": "integer"}
    ).evaluate("not json")

    assert result.action == GuardAction.DENY
    assert result.classification == "invalid_json"


def test_default_mode_still_denies_schema_mismatch():
    """Default json_mode=False keeps schema validation enabled."""
    result = Schema(action="deny", schema={"type": "integer"}).evaluate('"hello"')

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"


TUPLE_SCHEMA = {
    "type": "array",
    "items": [{"type": "integer"}, {"type": "string"}],
}


def test_tuple_items_validates_each_position():
    """Draft-07 list-form items validates each element positionally."""
    assert Schema(schema=TUPLE_SCHEMA).evaluate('[1, "a"]').action == GuardAction.ALLOW

    first = Schema(schema=TUPLE_SCHEMA).evaluate('["x", "a"]')
    assert first.action == GuardAction.DENY
    assert first.classification == "schema_mismatch"
    assert "integer at [0]" in first.explanation

    second = Schema(schema=TUPLE_SCHEMA).evaluate("[1, 2]")
    assert second.action == GuardAction.DENY
    assert "string at [1]" in second.explanation


def test_tuple_items_allows_fewer_items_than_schemas():
    """A tuple schema does not require every positional schema to be present."""
    assert Schema(schema=TUPLE_SCHEMA).evaluate("[1]").action == GuardAction.ALLOW


def test_tuple_items_allows_additional_items_by_default():
    """additionalItems defaults to true, so extra elements pass."""
    assert Schema(schema=TUPLE_SCHEMA).evaluate('[1, "a", true]').action == GuardAction.ALLOW


def test_tuple_items_rejects_additional_items_when_disabled():
    """additionalItems: false rejects elements past the tuple schema."""
    schema = {**TUPLE_SCHEMA, "additionalItems": False}
    result = Schema(schema=schema).evaluate('[1, "a", true]')

    assert result.action == GuardAction.DENY
    assert "Additional item not allowed at [2]" in result.explanation


def test_tuple_items_validates_additional_items_against_schema():
    """additionalItems as a schema validates every element past the tuple."""
    schema = {
        "type": "array",
        "items": [{"type": "integer"}],
        "additionalItems": {"type": "boolean"},
    }

    assert Schema(schema=schema).evaluate("[1, true, false]").action == GuardAction.ALLOW
    result = Schema(schema=schema).evaluate("[1, true, 3]")
    assert result.action == GuardAction.DENY
    assert "boolean at [2]" in result.explanation


def test_tuple_items_mismatch_is_denied_by_pipeline():
    """A tuple mismatch must deny instead of raising and failing open."""
    result = Pipeline(guards=[Schema(schema=TUPLE_SCHEMA)]).evaluate(
        '["x", "a"]', phase="postflight"
    )

    assert result.action == GuardAction.DENY


def test_tuple_items_false_schema_rejects_that_position():
    """A false tuple schema forbids a value at its position."""
    schema = {"type": "array", "items": [{"type": "integer"}, False]}

    assert Schema(schema=schema).evaluate("[1]").action == GuardAction.ALLOW
    result = Schema(schema=schema).evaluate("[1, 2]")
    assert result.action == GuardAction.DENY
    assert "Value not allowed at [1]" in result.explanation


def test_tuple_items_without_array_type_still_validate():
    """The items keyword applies to arrays even when type is omitted."""
    schema = {"items": [{"type": "integer"}]}

    assert Schema(schema=schema).evaluate("[1]").action == GuardAction.ALLOW
    result = Schema(schema=schema).evaluate('["x"]')
    assert result.action == GuardAction.DENY
    assert "integer at [0]" in result.explanation


def test_redact_action_is_rejected():
    """Schema cannot transform text, so redact is a config error."""
    from openlit.guard._base import GuardConfigError

    with pytest.raises(GuardConfigError, match="does not support action='redact'"):
        Schema(action="redact")


def test_untyped_object_schema_enforces_required_and_properties():
    """Object keywords apply when the schema omits an explicit type."""
    schema = {
        "properties": {"name": {"type": "string"}},
        "required": ["name"],
    }
    guard = Schema(schema=schema)

    assert guard.evaluate("{}").action == GuardAction.DENY
    assert guard.evaluate('{"name": 1}').action == GuardAction.DENY
    assert guard.evaluate('{"name": "ok"}').action == GuardAction.ALLOW


def test_untyped_array_schema_enforces_items():
    """Array item keywords apply when the schema omits an explicit type."""
    guard = Schema(schema={"items": {"type": "integer"}})

    assert guard.evaluate('[1, "x"]').action == GuardAction.DENY
    assert guard.evaluate("[1, 2]").action == GuardAction.ALLOW


# JSON Schema applies object and array keywords by shape, so a schema that leaves out
# "type" still validates the object and array it describes.
UNTYPED_OBJECT_SCHEMA = {
    "properties": {"name": {"type": "string"}},
    "required": ["name"],
}


def test_untyped_schema_checks_required_fields():
    """A schema with properties and required but no "type" still enforces them."""
    result = Schema(schema=UNTYPED_OBJECT_SCHEMA).evaluate("{}")

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"
    assert "name" in result.explanation


def test_untyped_schema_checks_property_types():
    """Property types are checked without a declared object type."""
    result = Schema(schema=UNTYPED_OBJECT_SCHEMA).evaluate('{"name": 42}')

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"


def test_untyped_schema_accepts_a_matching_object():
    """The untyped object schema still accepts a document that matches it."""
    result = Schema(schema=UNTYPED_OBJECT_SCHEMA).evaluate('{"name": "Ada"}')

    assert result.action == GuardAction.ALLOW


def test_untyped_schema_checks_array_items():
    """An items schema is applied to arrays without a declared array type."""
    schema = {"items": {"type": "integer"}}
    denied = Schema(schema=schema).evaluate('[1, "x"]')
    allowed = Schema(schema=schema).evaluate("[1, 2]")

    assert denied.action == GuardAction.DENY
    assert denied.classification == "schema_mismatch"
    assert allowed.action == GuardAction.ALLOW


# Malformed or tuple-form keywords must not raise out of the guard: it reports on the
# model's output, so a schema the validator cannot read is skipped, not fatal.
def test_untyped_schema_tolerates_malformed_keywords():
    """A non-mapping properties value and a non-list required value do not raise."""
    result = Schema(schema={"properties": None, "required": ["name"]}).evaluate("{}")

    assert result.action == GuardAction.DENY
    assert result.classification == "schema_mismatch"


def test_untyped_schema_skips_non_mapping_property_schema():
    """A property whose schema is not a mapping is skipped instead of raising."""
    schema = {"properties": {"name": None}, "required": ["name"]}
    result = Schema(schema=schema).evaluate('{"name": "Ada"}')

    assert result.action == GuardAction.ALLOW


def test_tuple_form_items_validates_positions():
    """A list of item schemas validates positionally and does not raise."""
    schema = {"items": [{"type": "integer"}, {"type": "string"}]}
    allowed = Schema(schema=schema).evaluate('[1, "a"]')
    denied = Schema(schema=schema).evaluate('["a", 1]')

    assert allowed.action == GuardAction.ALLOW
    assert denied.action == GuardAction.DENY
    assert denied.classification == "schema_mismatch"


def test_items_false_rejects_any_item():
    """items: false allows an empty array and denies one with items."""
    schema = {"items": False}
    allowed = Schema(schema=schema).evaluate("[]")
    denied = Schema(schema=schema).evaluate("[1]")

    assert allowed.action == GuardAction.ALLOW
    assert denied.action == GuardAction.DENY
    assert denied.classification == "schema_mismatch"
