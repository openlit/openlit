/** Apart from the rest: the library has 7000 files, and can take a while to load. */
import { it } from 'node:test';
import { assertAttributes, mockApi, onlySpan, require, spans } from '../harness.mjs';

const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js');
const api = await mockApi();

it('records ElevenLabs speech and transcripts', async () => {
  const client = new ElevenLabsClient({ apiKey: 'test', baseUrl: api.url, maxRetries: 0 });
  api.answers = () => Buffer.from('audio');
  await client.textToSpeech.convert('voice', { text: 'Hello', modelId: 'eleven_multilingual_v2' });
  assertAttributes(onlySpan(), {
    'gen_ai.provider.name': 'elevenlabs',
    'gen_ai.request.model': 'eleven_multilingual_v2',
    'gen_ai.output.type': 'speech',
    'gen_ai.input.messages': [{ role: 'user', parts: [{ type: 'text', content: 'Hello' }] }],
    'server.address': '127.0.0.1',
  });

  api.answers = () => ({
    language_code: 'en',
    language_probability: 1,
    text: 'Hello',
    words: [],
    transcription_id: 't-1',
  });
  await client.speechToText.convert({ file: Buffer.from('a'), modelId: 'scribe_v1' });
  assertAttributes(spans()[1], { 'gen_ai.response.id': 't-1', 'gen_ai.output.type': 'text' });
});
