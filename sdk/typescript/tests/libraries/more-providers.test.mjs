/** Providers with clients of their own shape. */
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

const model = 'gpt-4o';
const api = await mockApi();

it('records Portkey, under the name of the provider behind it', async () => {
  const { Portkey } = require('portkey-ai');
  const client = new Portkey({ apiKey: 'test', baseURL: api.url, provider: 'openai' });
  api.answers = openaiShape(model);
  await client.chat.completions.create({ model, messages });
  assertChat(onlySpan(), { provider: 'openai', model });
});

it('records streams and kept prompts with Portkey', async () => {
  const { Portkey } = require('portkey-ai');
  const client = new Portkey({ apiKey: 'test', baseURL: api.url });
  api.answers = openaiShape(model);
  await readAll(await client.chat.completions.create({ model, messages, stream: true }));
  await client.prompts.completions.create({ promptID: 'greeting', variables: {} });
  const [chat, prompt] = spans();
  assertChat(chat, { provider: 'portkey', model, streamed: true });
  assertAttributes(prompt, {
    'gen_ai.operation.name': 'chat',
    'gen_ai.prompt.name': 'greeting',
    'gen_ai.usage.input_tokens': 12,
  });
});

it('records Sarvam chat, translation and transcripts', async () => {
  const { SarvamAIClient } = require('sarvamai');
  const client = new SarvamAIClient({ apiSubscriptionKey: 'test', baseUrl: api.url });
  api.answers = openaiShape('sarvam-m');
  await client.chat.completions({ model: 'sarvam-m', messages });
  api.answers = () => ({ request_id: 'r', translated_text: 'Namaste' });
  await client.text.translate({
    input: 'Hello',
    source_language_code: 'en-IN',
    target_language_code: 'hi-IN',
  });
  const [chat, translation] = spans();
  assertChat(chat, { provider: 'sarvam', model: 'sarvam-m' });
  assertAttributes(translation, {
    'gen_ai.operation.name': 'generate_content',
    'gen_ai.output.type': 'text',
    'gen_ai.response.id': 'r',
    'gen_ai.output.messages': [
      { role: 'assistant', parts: [{ type: 'text', content: 'Namaste' }] },
    ],
  });
});

it('records Prem AI', async () => {
  const { default: PremAI } = require('premai');
  const client = new PremAI({ apiKey: 'test', baseUrl: api.url, baseURL: api.url });
  api.answers = openaiShape(model);
  await client.chat.completions({ project_id: 1, model, messages });
  assertChat(onlySpan(), { provider: 'premai', model });
});

it('records chats with Julep agents, and their tasks', async () => {
  const { Julep } = require('@julep/sdk');
  const client = new Julep({ apiKey: 'test', baseURL: api.url, maxRetries: 0 });
  api.answers = openaiShape(model);
  await client.sessions.chat('session-1', { messages, agent: 'agent-1' });
  api.answers = () => ({ id: 'e' });
  await client.executions.create('task-1', { input: { city: 'Paris' } });
  const [chat, task] = spans();
  assertAttributes(chat, {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.provider.name': 'julep',
    'gen_ai.agent.id': 'agent-1',
    'gen_ai.conversation.id': 'session-1',
    'gen_ai.usage.output_tokens': 5,
  });
  assert.equal(chat.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
  assert.equal(task.attributes['gen_ai.operation.name'], 'invoke_agent');
});

const usage = { promptTokens: 12, completionTokens: 5, totalTokens: 17 };
const said = (text) => ({ role: 'ASSISTANT', content: [{ type: 'TEXT', text }] });
function oracle() {
  const { GenerativeAiInferenceClient } = require('oci-generativeaiinference');
  const { generateKeyPairSync } = require('node:crypto');
  const { SimpleAuthenticationDetailsProvider, Region } = require('oci-common');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const authenticationDetailsProvider = new SimpleAuthenticationDetailsProvider(
    'ocid1.tenancy.oc1..a',
    'ocid1.user.oc1..a',
    '00:11',
    privateKey,
    null,
    Region.US_ASHBURN_1
  );
  const client = new GenerativeAiInferenceClient({ authenticationDetailsProvider });
  client.endpoint = api.url;
  return client;
}
const chatDetails = (isStream) => ({
  compartmentId: 'c',
  servingMode: { servingType: 'ON_DEMAND', modelId: 'meta.llama' },
  chatRequest: {
    apiFormat: 'GENERIC',
    isStream,
    maxTokens: 50,
    messages: [{ role: 'USER', content: [{ type: 'TEXT', text: 'Weather?' }] }],
  },
});

it('records Oracle Cloud', async () => {
  api.answers = () => ({
    modelId: 'meta.llama',
    chatResponse: {
      apiFormat: 'GENERIC',
      choices: [{ index: 0, message: said('It is sunny'), finishReason: 'stop' }],
      usage,
    },
  });
  await oracle().chat({ chatDetails: chatDetails(false) });
  const span = onlySpan();
  assertAttributes(span, {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'oracle_cloud.generative_ai',
    'gen_ai.request.model': 'meta.llama',
    'gen_ai.request.max_tokens': 50,
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.response.finish_reasons': ['stop'],
  });
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
});

for (const [how, read] of [
  ['an iterator', async (stream) => void (await readAll(stream))],
  [
    'a reader',
    async (stream) => {
      const reader = stream.getReader();
      while (!(await reader.read()).done);
    },
  ],
]) {
  it(`records Oracle Cloud's streams, read with ${how}`, async () => {
    api.answers = () => ({
      events: [
        { index: 0, message: said('It is ') },
        { index: 0, message: said('sunny') },
        { finishReason: 'stop', usage },
      ],
    });
    await read(await oracle().chat({ chatDetails: chatDetails(true) }));
    const span = onlySpan();
    assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
    assertAttributes(span, { 'gen_ai.usage.output_tokens': 5 });
  });
}
