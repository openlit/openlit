import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertAttributes, mockApi, onlySpan, require } from '../harness.mjs';

const Replicate = require('replicate');
const api = await mockApi();

it('records runs', async () => {
  api.answers = () => ({ id: 'p', status: 'succeeded', output: ['It is ', 'sunny'] });
  const client = new Replicate({ auth: 'test', baseUrl: api.url });
  await client.run('meta/llama', { input: { prompt: 'Weather?', temperature: 0.5 } });
  const span = onlySpan();
  assert.equal(span.name, 'generate_content meta/llama');
  assertAttributes(span, {
    'gen_ai.provider.name': 'replicate',
    'gen_ai.request.temperature': 0.5,
  });
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
});
