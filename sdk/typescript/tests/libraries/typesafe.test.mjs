import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertAttributes, mockApi, onlySpan, require } from '../harness.mjs';

const { TypeSafeClient, noul } = require('@typesafe-ai/sdk');
const api = await mockApi();

it('records System One', async () => {
  api.answers = () => ({
    model: 'jev-1',
    answers: { billing: { noul: 'yes' } },
    usage: { input_tokens: 12, output_tokens: 5 },
  });
  const client = new TypeSafeClient({ apiKey: 'test', baseURL: api.url });
  await client.systemOne({ state: 'Charged twice', questions: { billing: noul('Billing?') } });
  const span = onlySpan();
  assertAttributes(span, {
    'gen_ai.provider.name': 'typesafe',
    'gen_ai.output.type': 'json',
    'gen_ai.response.model': 'jev-1',
    'gen_ai.usage.input_tokens': 12,
  });
  assert.match(span.attributes['gen_ai.output.messages'][0].parts[0].content, /billing/);
});
