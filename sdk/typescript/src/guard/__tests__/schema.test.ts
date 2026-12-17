import { Schema } from '../schema';
import { GuardAction } from '../base';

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
