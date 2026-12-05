import { GuardAction } from '../base';
import { Schema } from '../schema';

describe('Schema guard', () => {
  it('json mode only requires parseable JSON even with a schema', () => {
    const result = new Schema({
      jsonMode: true,
      schema: { type: 'integer' },
    }).evaluate('"hello"');

    expect(result.action).toBe(GuardAction.ALLOW);
  });

  it('json mode still rejects invalid JSON', () => {
    const result = new Schema({ jsonMode: true }).evaluate('not json');

    expect(result.action).toBe(GuardAction.DENY);
  });
});
