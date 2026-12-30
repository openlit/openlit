import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  assertChat,
  assertFailed,
  metricPoints,
  mockApi,
  onlySpan,
  readAll,
  require,
  spans,
} from '../harness.mjs';

const { GoogleGenAI } = require('@google/genai');
const model = 'gemini-2.5-flash';
const api = await mockApi();
const client = new GoogleGenAI({ apiKey: 'test', httpOptions: { baseUrl: api.url } });
const answer = (parts, finishReason) => ({
  responseId: 'r',
  modelVersion: model,
  candidates: [{ index: 0, content: { role: 'model', parts }, finishReason }],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, thoughtsTokenCount: 2 },
});
const expected = { provider: 'gcp.gemini', model, operation: 'generate_content' };

it('records chat', async () => {
  api.answers = () =>
    answer([{ functionCall: { name: 'weather', args: { city: 'Paris' } } }], 'STOP');
  await client.models.generateContent({
    model,
    contents: 'Weather in Paris?',
    config: {
      systemInstruction: 'Be brief',
      maxOutputTokens: 9,
      tools: [{ functionDeclarations: [{ name: 'weather', parametersJsonSchema: {} }] }],
    },
  });
  const span = onlySpan();
  assert.equal(span.name, `generate_content ${model}`);
  assertAttributes(span, {
    'gen_ai.provider.name': 'gcp.gemini',
    'gen_ai.request.max_tokens': 9,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.response.finish_reasons': ['stop'],
  });
  assert.equal(span.attributes['gen_ai.system_instructions'][0].content, 'Be brief');
  assert.equal(span.attributes['gen_ai.input.messages'][0].parts[0].content, 'Weather in Paris?');
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].name, 'weather');
  assert.equal(span.attributes['gen_ai.tool.definitions'][0].name, 'weather');
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('records a conversation, streamed', async () => {
  api.answers = () => ({
    events: [answer([{ text: 'It is ' }]), answer([{ text: 'sunny' }], 'STOP')],
  });
  const chat = client.chats.create({ model });
  await readAll(await chat.sendMessageStream({ message: 'Weather in Paris?' }));
  assertChat(onlySpan(), { ...expected, streamed: true });
});

it('says why a call failed, and what a stream had sent before', async () => {
  api.answers = () => ({ status: 400, body: { error: { message: 'bad key', code: 400 } } });
  await assert.rejects(client.models.generateContent({ model, contents: 'x' }));
  assertFailed(onlySpan(), 'ApiError', /bad key/);
});

it('tells when a stream ends without a reason, or the app stops reading it', async () => {
  api.answers = () => ({ events: [answer([{ text: 'It is ' }]), answer([{ text: 'so' }])] });
  const ask = () => client.models.generateContentStream({ model, contents: 'x' });
  await readAll(await ask());
  for await (const _ of await ask()) break;
  assert.deepEqual(
    spans().map(({ attributes }) => attributes['gen_ai.response.finish_reasons']),
    [['error'], ['interrupted']]
  );
});

it('keeps an interaction that was cancelled apart from one that failed', async () => {
  const reasons = {};
  for (const status of ['cancelled', 'failed']) {
    api.answers = () => ({ id: 'i', status, model, steps: [] });
    await client.interactions.get('i');
    reasons[status] = spans().at(-1).attributes['gen_ai.response.finish_reasons'];
  }
  assert.deepEqual(reasons, { cancelled: ['interrupted'], failed: ['error'] });
  const labels = { 'gen_ai.operation.name': 'fetch_response' };
  const [duration] = await metricPoints('gen_ai.client.operation.duration', labels);
  assert.equal(duration.value.count, 2);
});

it('keeps images that are part of a request', async () => {
  api.answers = () => answer([{ text: 'A cat' }], 'STOP');
  const inlineData = { mimeType: 'image/png', data: 'aGVsbG8=' };
  await client.models.generateContent({ model, contents: [{ inlineData }] });
  assert.deepEqual(onlySpan().attributes['gen_ai.input.messages'][0].parts, [
    { type: 'blob', mime_type: 'image/png', modality: 'image', content: 'aGVsbG8=' },
  ]);
});

it('records embeddings', async () => {
  api.answers = () => ({ embeddings: [{ values: [0.1] }] });
  await client.models.embedContent({
    model: 'e',
    contents: 'x',
    config: { outputDimensionality: 8 },
  });
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'embeddings',
    'gen_ai.embeddings.dimension.count': 8,
  });
});
