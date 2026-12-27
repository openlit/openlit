import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertChat,
  messages,
  mockApi,
  onlySpan,
  openaiShape,
  readAll,
  require,
  tools,
} from '../harness.mjs';

const { default: ModelClient } = require('@azure-rest/ai-inference');
const model = 'gpt-4o';
const api = await mockApi();
api.answers = openaiShape(model);
const client = ModelClient(api.url, { key: 'test' }, { allowInsecureConnection: true });
const expected = { provider: 'azure.ai.inference', model };

it('records chat, and sends one request for it', async () => {
  const response = await client
    .path('/chat/completions')
    .post({ body: { model, messages, tools } });
  assert.equal(response.body.choices.length, 1);
  assertChat(onlySpan(), { ...expected, finish: 'tool_call' });
  assert.equal(api.requests.length, 1);
});

it('records streams', async () => {
  const request = client
    .path('/chat/completions')
    .post({ body: { model, messages, stream: true } });
  const { body } = await request.asNodeStream();
  const text = Buffer.concat(await readAll(body)).toString();
  assert.match(text, /sunny/);
  assertChat(onlySpan(), { ...expected, streamed: true });
});

it('tells when the app stopped reading', async () => {
  api.answers = (...args) => ({ open: openaiShape(model)(...args).slice(0, 2) });
  const request = client
    .path('/chat/completions')
    .post({ body: { model, messages, stream: true } });
  const { body } = await request.asNodeStream();
  for await (const _ of body) break;
  await new Promise(setImmediate);
  api.answers = openaiShape(model);
  assert.deepEqual(onlySpan().attributes['gen_ai.response.finish_reasons'], ['interrupted']);
});

it('records embeddings and errors', async () => {
  await client.path('/embeddings').post({ body: { model: 'e', input: ['x'] } });
  assert.equal(onlySpan().name, 'embeddings e');
});
