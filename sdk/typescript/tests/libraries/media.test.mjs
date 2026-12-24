import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  assertChat,
  messages,
  mockApi,
  onlySpan,
  openaiShape,
  readAll,
  require,
  spans,
} from '../harness.mjs';

const { AssemblyAI } = require('assemblyai');
// Its CommonJS build does not load.
const { AI21 } = await import('ai21');
const { VertexAI } = require('@google-cloud/vertexai');
const api = await mockApi();

it('records AssemblyAI transcripts and chat', async () => {
  const client = new AssemblyAI({ apiKey: 'test', baseUrl: api.url });
  const base = { id: 't-1', speech_model_used: 'universal' };
  api.answers = () => ({ ...base, status: 'completed', text: 'Hello', audio_duration: 60 });
  const audio_url = 'https://example.com/a.mp3';
  await client.transcripts.transcribe({ audio_url, speech_models: ['universal'] });
  assertAttributes(onlySpan(), {
    'gen_ai.provider.name': 'assemblyai',
    'gen_ai.request.model': 'universal',
    'gen_ai.output.type': 'text',
    'gen_ai.response.id': 't-1',
    'gen_ai.output.messages': [{ role: 'assistant', parts: [{ type: 'text', content: 'Hello' }] }],
  });

  api.answers = () => ({ ...base, status: 'error', error: 'bad audio' });
  await client.transcripts.transcribe({ audio_url });
  assert.equal(spans()[1].status.code, 2);
});

it('records AI21', async () => {
  const client = new AI21({ apiKey: 'test', baseURL: api.url, maxRetries: 0 });
  const expected = { provider: 'ai21', model: 'jamba-large' };
  api.answers = openaiShape('jamba-large');
  await client.chat.completions.create({ model: 'jamba-large', messages });
  assertChat(onlySpan(), expected);
  const stream = await client.chat.completions.create({
    model: 'jamba-large',
    messages,
    stream: true,
  });
  await readAll(stream);
  assertChat(spans()[1], { ...expected, streamed: true });
});

const gemini = {
  candidates: [
    { content: { role: 'model', parts: [{ text: 'It is sunny' }] }, finishReason: 'STOP' },
  ],
  usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5 },
};
const { fetch } = globalThis;

it('records Vertex AI', async (t) => {
  // The library always calls Google over HTTPS.
  t.after(() => (globalThis.fetch = fetch));
  globalThis.fetch = async (url) =>
    String(url).includes('stream')
      ? new Response(`data: ${JSON.stringify(gemini)}\r\n\r\n`)
      : new Response(JSON.stringify(gemini), { headers: { 'content-type': 'application/json' } });
  const authClient = {
    getAccessToken: async () => ({ token: 'x' }),
    getRequestHeaders: async () => ({}),
  };
  const vertex = new VertexAI({
    project: 'p',
    location: 'us-central1',
    googleAuthOptions: { authClient },
  });
  const model = vertex.getGenerativeModel({ model: 'gemini-2.5-flash' });
  await model.generateContent('Weather in Paris?');
  const chat = model.startChat({});
  const { stream } = await chat.sendMessageStream('Weather in Paris?');
  await readAll(stream);
  await new Promise(setImmediate);
  const [plain, streamed, ...rest] = spans();
  assert.equal(rest.length, 0);
  for (const span of [plain, streamed]) {
    assertAttributes(span, {
      'gen_ai.provider.name': 'gcp.vertex_ai',
      'gen_ai.request.model': 'gemini-2.5-flash',
      'gen_ai.usage.input_tokens': 12,
      'gen_ai.usage.output_tokens': 5,
      'server.address': 'us-central1-aiplatform.googleapis.com',
      'gen_ai.input.messages': [
        { role: 'user', parts: [{ type: 'text', content: 'Weather in Paris?' }] },
      ],
    });
  }
  assert.equal(streamed.attributes['gen_ai.request.stream'], true);
});
