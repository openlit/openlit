import { GuardAction } from '../base';
import { Schema } from '../schema';

const TUPLE_SCHEMA = {
  type: 'array',
  items: [{ type: 'integer' }, { type: 'string' }],
};

describe('Schema Guard tuple items', () => {
  it('validates each positional item', () => {
    expect(new Schema({ schema: TUPLE_SCHEMA }).evaluate('[1, "a"]').action).toBe(GuardAction.ALLOW);

    const first = new Schema({ schema: TUPLE_SCHEMA }).evaluate('["x", "a"]');
    expect(first.action).toBe(GuardAction.DENY);
    expect(first.classification).toBe('schema_mismatch');
    expect(first.explanation).toContain('integer at [0]');

    const second = new Schema({ schema: TUPLE_SCHEMA }).evaluate('[1, 2]');
    expect(second.action).toBe(GuardAction.DENY);
    expect(second.explanation).toContain('string at [1]');
  });

  it('allows fewer items than positional schemas', () => {
    expect(new Schema({ schema: TUPLE_SCHEMA }).evaluate('[1]').action).toBe(GuardAction.ALLOW);
  });

  it('allows additional items by default', () => {
    expect(new Schema({ schema: TUPLE_SCHEMA }).evaluate('[1, "a", true]').action).toBe(GuardAction.ALLOW);
  });

  it('rejects additional items when additionalItems is false', () => {
    const schema = { ...TUPLE_SCHEMA, additionalItems: false };
    const result = new Schema({ schema }).evaluate('[1, "a", true]');
    expect(result.action).toBe(GuardAction.DENY);
    expect(result.explanation).toContain('Additional item not allowed at [2]');
  });

  it('validates additional items against a schema', () => {
    const schema = {
      type: 'array',
      items: [{ type: 'integer' }],
      additionalItems: { type: 'boolean' },
    };
    expect(new Schema({ schema }).evaluate('[1, true, false]').action).toBe(GuardAction.ALLOW);
    const result = new Schema({ schema }).evaluate('[1, true, 3]');
    expect(result.action).toBe(GuardAction.DENY);
    expect(result.explanation).toContain('boolean at [2]');
  });

  it('rejects a tuple position whose schema is false', () => {
    const schema = { type: 'array', items: [{ type: 'integer' }, false] };
    expect(new Schema({ schema }).evaluate('[1]').action).toBe(GuardAction.ALLOW);
    const result = new Schema({ schema }).evaluate('[1, 2]');
    expect(result.action).toBe(GuardAction.DENY);
    expect(result.explanation).toContain('Value not allowed at [1]');
  });

  it('validates tuple items when type is omitted', () => {
    const schema = { items: [{ type: 'integer' }] };
    expect(new Schema({ schema }).evaluate('[1]').action).toBe(GuardAction.ALLOW);
    const result = new Schema({ schema }).evaluate('["x"]');
    expect(result.action).toBe(GuardAction.DENY);
    expect(result.explanation).toContain('integer at [0]');
  });
});

describe('Schema', () => {
  it('allows valid JSON matching a typed object schema', () => {
    const guard = new Schema({
      schema: {
        type: 'object',
        required: ['name'],
        properties: { name: { type: 'string' } },
      },
    });
    const result = guard.evaluate('{"name": "openlit"}');
    expect(result.action).toBe(GuardAction.ALLOW);
  });

  it('denies invalid JSON', () => {
    const guard = new Schema({ jsonMode: true });
    const result = guard.evaluate('not json');
    expect(result.action).toBe(GuardAction.DENY);
    expect(result.classification).toBe('invalid_json');
  });

  it('validates required and properties when schema omits type', () => {
    const guard = new Schema({
      schema: {
        required: ['name'],
        properties: {
          name: { type: 'string' },
          count: { type: 'integer' },
        },
      },
    });

    const missingRequired = guard.evaluate('{"count": 1}');
    expect(missingRequired.action).toBe(GuardAction.DENY);
    expect(missingRequired.classification).toBe('schema_mismatch');
    expect(missingRequired.explanation).toContain("Missing required field 'name'");

    const wrongPropType = guard.evaluate('{"name": "ok", "count": "bad"}');
    expect(wrongPropType.action).toBe(GuardAction.DENY);
    expect(wrongPropType.classification).toBe('schema_mismatch');
    expect(wrongPropType.explanation).toContain('Expected integer at .count');
  });

  it('validates items when array schema omits type', () => {
    const guard = new Schema({
      schema: {
        items: { type: 'integer' },
      },
    });

    const valid = guard.evaluate('[1, 2, 3]');
    expect(valid.action).toBe(GuardAction.ALLOW);

    const invalid = guard.evaluate('[1, "two", 3]');
    expect(invalid.action).toBe(GuardAction.DENY);
    expect(invalid.classification).toBe('schema_mismatch');
    expect(invalid.explanation).toContain('Expected integer at [1]');
  });
});
