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

const { CohereClient, CohereClientV2 } = require('cohere-ai');
const model = 'command';
const api = await mockApi();
const options = { token: 'test', environment: api.url, maxRetries: 0 };
const v1 = new CohereClient(options);
const v2 = new CohereClientV2(options);
const usage = { billed_units: { input_tokens: 12, output_tokens: 5 } };
const expected = { provider: 'cohere', model };

it('records chat', async () => {
  const call = {
    id: 'c',
    type: 'function',
    function: { name: 'weather', arguments: '{"city":"Paris"}' },
  };
  api.answers = () => ({
    id: 'r',
    finish_reason: 'TOOL_CALL',
    message: { role: 'assistant', tool_calls: [call] },
    usage,
  });
  await v2.chat({ model, messages, tools });
  const span = onlySpan();
  assertChat(span, { ...expected, finish: 'tool_call' });
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('records streams', async () => {
  const text = (value) => ({
    type: 'content-delta',
    index: 0,
    delta: { message: { content: { text: value } } },
  });
  api.answers = () => [
    { type: 'message-start', id: 'r', delta: { message: { role: 'assistant' } } },
    text('It is '),
    text('sunny'),
    { type: 'message-end', delta: { finish_reason: 'COMPLETE', usage } },
  ];
  await readAll(await v2.chatStream({ model, messages }));
  assertChat(onlySpan(), { ...expected, streamed: true });
});

it('records the first version of the API', async () => {
  api.answers = () => ({
    text: 'It is sunny',
    generation_id: 'g',
    finish_reason: 'COMPLETE',
    meta: usage,
  });
  await v1.chat({
    model,
    message: 'Weather?',
    preamble: 'Be brief',
    chatHistory: [{ role: 'CHATBOT', message: 'Hi' }],
  });
  const span = onlySpan();
  assertChat(span, expected);
  assert.deepEqual(
    span.attributes['gen_ai.input.messages'].map(({ role }) => role),
    ['assistant', 'user']
  );
});

it('records streams of the first version of the API', async () => {
  const text = (value) => ({ event_type: 'text-generation', text: value });
  const response = { text: 'It is sunny', generation_id: 'g', meta: usage };
  api.answers = () => ({
    lines: [
      { event_type: 'stream-start', generation_id: 'g' },
      text('It is '),
      text('sunny'),
      { event_type: 'stream-end', finish_reason: 'COMPLETE', response },
    ],
  });
  await readAll(await v1.chatStream({ model, message: 'Weather?' }));
  assertChat(onlySpan(), { ...expected, streamed: true });
});

it('records embeddings', async () => {
  api.answers = () => ({ id: 'e', embeddings: { float: [[0.1]] }, texts: ['x'], meta: usage });
  await v2.embed({
    model: 'embed-v4.0',
    inputType: 'search_query',
    texts: ['x'],
    embeddingTypes: ['float'],
  });
  assertAttributes(onlySpan(), { 'gen_ai.usage.input_tokens': 12 });
});
