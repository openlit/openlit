import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  assertChat,
  messages,
  mockApi,
  onlySpan,
  readAll,
  require,
  tools,
} from '../harness.mjs';

const { Ollama } = require('ollama');
const model = 'llama3.2';
const api = await mockApi();
const client = new Ollama({ host: api.url });
const totals = { model, done: true, done_reason: 'stop', prompt_eval_count: 12, eval_count: 5 };
const expected = { provider: 'ollama', model };

it('records chat', async () => {
  const call = { function: { name: 'weather', arguments: { city: 'Paris' } } };
  api.answers = () => ({ ...totals, message: { role: 'assistant', content: 'It is sunny' } });
  await client.chat({ model, messages, options: { temperature: 0.5, num_predict: 9 } });
  const span = onlySpan();
  assertChat(span, expected);
  assertAttributes(span, { 'gen_ai.request.temperature': 0.5, 'gen_ai.request.max_tokens': 9 });
  api.answers = () => ({ ...totals, message: { content: '', tool_calls: [call] } });
  await client.chat({ model, messages, tools });
});

it('records streams', async () => {
  api.answers = () => ({
    lines: [
      { model, message: { role: 'assistant', content: 'It is ' }, done: false },
      { ...totals, message: { role: 'assistant', content: 'sunny' } },
    ],
  });
  await readAll(await client.chat({ model, messages, stream: true }));
  assertChat(onlySpan(), { ...expected, streamed: true });
});

it('records text generation', async () => {
  api.answers = () => ({ ...totals, response: 'It is sunny' });
  const options = { num_predict: -1 };
  await client.generate({ model, prompt: 'Weather?', system: 'Be brief', options });
  const span = onlySpan();
  assert.equal(span.attributes['gen_ai.request.max_tokens'], undefined);
  assert.equal(span.name, `text_completion ${model}`);
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
  assert.equal(span.attributes['gen_ai.system_instructions'][0].content, 'Be brief');
});

it('records embeddings', async () => {
  api.answers = () => ({ model, embeddings: [[0.1]], prompt_eval_count: 7 });
  await client.embed({ model, input: 'x' });
  assertAttributes(onlySpan(), { 'gen_ai.usage.input_tokens': 7 });
});

it('tells streamed tool calls apart, which Ollama does not number', async () => {
  const cities = ['Oslo', 'Rome'];
  const chunk = (city) => ({
    model,
    message: { content: '', tool_calls: [{ function: { name: 'weather', arguments: { city } } }] },
    done: false,
  });
  const last = { ...totals, prompt_eval_cached_count: 8, message: { content: '' } };
  api.answers = () => ({ lines: [...cities.map(chunk), last] });
  await readAll(await client.chat({ model, messages, tools, stream: true }));
  const { attributes } = onlySpan();
  const calls = attributes['gen_ai.output.messages'][0].parts;
  assert.deepEqual(
    calls.map((call) => call.arguments.city),
    cities
  );
  assert.equal(attributes['gen_ai.usage.cache_read.input_tokens'], 8);
});
