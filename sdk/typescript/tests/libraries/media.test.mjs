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
