import { Schema } from '../schema';
import { Pipeline } from '../pipeline';
import { GuardAction } from '../base';

// OpenAI strict structured outputs write an optional field as a union with null.
const NULLABLE_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    nickname: { type: ['string', 'null'] },
  },
  required: ['name', 'nickname'],
};

describe('Schema guard with a list of types', () => {
  it.each(['{"name": "Ada", "nickname": null}', '{"name": "Ada", "nickname": "A"}'])(
    'accepts a value matching any listed type: %s',
    (text) => {
      expect(new Schema({ schema: NULLABLE_SCHEMA }).evaluate(text).action).toBe(GuardAction.ALLOW);
    },
  );

  it.each(['42', 'true', '[]'])('denies a value matching none of the listed types: %s', (value) => {
    const result = new Schema({ schema: NULLABLE_SCHEMA }).evaluate(
      `{"name": "Ada", "nickname": ${value}}`,
    );

    expect(result.action).toBe(GuardAction.DENY);
    expect(result.classification).toBe('schema_mismatch');
    expect(result.explanation).toContain('string or null at .nickname');
  });

  it('keeps rejecting booleans and fractions for a nullable integer', () => {
    const guard = new Schema({ schema: { type: ['integer', 'null'] } });

    expect(guard.evaluate('true').action).toBe(GuardAction.DENY);
    expect(guard.evaluate('1.5').action).toBe(GuardAction.DENY);
    expect(guard.evaluate('1').action).toBe(GuardAction.ALLOW);
    expect(guard.evaluate('null').action).toBe(GuardAction.ALLOW);
  });

  it('checks required fields, properties and items when the type is a list', () => {
    const schema = {
      type: ['object', 'null'],
      required: ['tags'],
      properties: { tags: { type: ['array', 'null'], items: { type: 'string' } } },
    };
    const guard = new Schema({ schema });

    expect(guard.evaluate('null').action).toBe(GuardAction.ALLOW);
    expect(guard.evaluate('{"tags": ["a"]}').action).toBe(GuardAction.ALLOW);
    expect(guard.evaluate('{"tags": null}').action).toBe(GuardAction.ALLOW);

    const missing = guard.evaluate('{}');
    expect(missing.action).toBe(GuardAction.DENY);
    expect(missing.explanation).toContain("Missing required field 'tags'");

    const badItem = guard.evaluate('{"tags": ["a", 1]}');
    expect(badItem.action).toBe(GuardAction.DENY);
    expect(badItem.explanation).toContain('at .tags[1]');
  });

  it.each([{ type: 'object' }, { type: ['object', 'null'] }])(
    'only counts the object\'s own keys as fields: %j',
    (base) => {
      const guard = new Schema({
        schema: {
          ...base,
          required: ['constructor'],
          properties: { toString: { type: 'string' } },
        },
      });

      const missing = guard.evaluate('{}');
      expect(missing.action).toBe(GuardAction.DENY);
      expect(missing.explanation).toContain("Missing required field 'constructor'");

      expect(guard.evaluate('{"constructor": 1}').action).toBe(GuardAction.ALLOW);
      expect(guard.evaluate('{"constructor": 1, "toString": 2}').action).toBe(GuardAction.DENY);
    },
  );

  it.each([
    [['strng', 'null'], '42', GuardAction.DENY],
    [['strng', 'null'], 'null', GuardAction.ALLOW],
    [['strng'], '42', GuardAction.ALLOW],
  ])('ignores unknown type names: %j with %s', (type, value, action) => {
    expect(new Schema({ schema: { type } }).evaluate(value).action).toBe(action);
  });

  it('leaves single-type error messages unchanged', () => {
    const result = new Schema({ schema: { type: 'object' } }).evaluate('[]');

    expect(result.explanation).toBe('Expected object at root, got array');
  });

  it('denies a mismatch in a postflight pipeline', () => {
    const result = new Pipeline({ guards: [new Schema({ schema: NULLABLE_SCHEMA })] }).evaluate(
      '{"name": "Ada", "nickname": 42}',
      'postflight',
    );

    expect(result.action).toBe(GuardAction.DENY);
  });
});
