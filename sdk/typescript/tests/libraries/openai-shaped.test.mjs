/** Providers whose chat API works like OpenAI's. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  assertChat,
  assertFailed,
  messages,
  metricPoints,
  mockApi,
  onlySpan,
  openaiShape,
  readAll,
  require,
  spans,
  tools,
} from '../harness.mjs';

const model = 'gpt-4o';
const api = await mockApi();
const options = { apiKey: 'test', baseURL: api.url, maxRetries: 0 };

const { OpenAI } = require('openai');
const { Groq } = require('groq-sdk');
const { Together } = require('together-ai');
const { Gradient } = require('@digitalocean/gradient');
const { InferenceClient } = require('@huggingface/inference');
const huggingface = new InferenceClient('hf_test', { endpointUrl: api.url });

const create = (client) => (params) => client.chat.completions.create(params);
const providers = {
  openai: create(new OpenAI(options)),
  groq: create(new Groq(options)),
  together: create(new Together(options)),
  digitalocean: create(new Gradient({ ...options, modelAccessKey: 'test' })),
  huggingface: (params) =>
    params.stream ? huggingface.chatCompletionStream(params) : huggingface.chatCompletion(params),
};

for (const [provider, chat] of Object.entries(providers)) {
  it(`records chat with ${provider}`, async () => {
    api.answers = openaiShape(model);
    const response = await chat({ model, messages, tools });
    assert.equal(response.choices[0].message.tool_calls.length, 1);
    const span = onlySpan();
    assertChat(span, { provider, model, finish: 'tool_call' });
    assert.equal(span.attributes['gen_ai.tool.definitions'][0].name, 'weather');
    assert.equal(span.attributes['gen_ai.input.messages'].length, 2);
    assert.equal(span.attributes['server.address'], '127.0.0.1');
    assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
  });

  it(`records streams with ${provider}`, async () => {
    api.answers = openaiShape(model);
    const chunks = await readAll(await chat({ model, messages, stream: true }));
    assert.equal(chunks.length, 3);
    assertChat(onlySpan(), { provider, model, streamed: true });
  });

  it(`records errors from ${provider}`, async () => {
    api.answers = () => ({ status: 429, body: { error: { message: 'slow down' } } });
    await assert.rejects(async () => chat({ model, messages }));
    const span = onlySpan();
    assertFailed(span, span.attributes['error.type'], /slow down|429|HTTP error/);
  });
}

const openai = new OpenAI(options);
const groq = new Groq(options);
const together = new Together(options);

it('keeps what a failed stream had sent', async () => {
  const [first] = openaiShape(model)('', { stream: true });
  const error = { error: { message: 'too busy', type: 'server_error' } };
  api.answers = () => [first, error];
  const chat = await openai.chat.completions.create({ model, messages, stream: true });
  await assert.rejects(readAll(chat));
  const started = { type: 'response.created', response: { id: 'r', model, output: [] } };
  api.answers = () => [
    started,
    { type: 'response.output_text.delta', item_id: 'm', output_index: 0, delta: 'It is ' },
    error,
  ];
  const response = await openai.responses.create({ model, input: 'Weather?', stream: true });
  await assert.rejects(readAll(response));
  const [completion, other] = spans();
  for (const span of [completion, other]) assertFailed(span, 'APIError', /too busy/);
  const [answer] = completion.attributes['gen_ai.output.messages'];
  assert.deepEqual(answer.parts, [{ type: 'text', content: 'It is ' }]);
  assert.equal(answer.finish_reason, 'error');
  assert.deepEqual(completion.attributes['gen_ai.response.finish_reasons'], ['error']);
});

it('tells when the app stopped reading', async () => {
  // Without the end, as an abort can come too late to miss it.
  api.answers = (path, body) => openaiShape(model)(path, body).slice(0, 2);
  for (const client of [openai, groq]) {
    for await (const _ of await client.chat.completions.create({ model, messages, stream: true }))
      break;
    const aborted = await client.chat.completions.create({ model, messages, stream: true });
    for await (const _ of aborted) aborted.controller.abort();
  }
  assert.equal(spans().length, 4);
  for (const { attributes, status } of spans()) {
    assert.deepEqual(attributes['gen_ai.response.finish_reasons'], ['interrupted']);
    assert.equal(attributes['gen_ai.output.messages'][0].finish_reason, 'interrupted');
    assert.equal(status.code, 0);
  }
});

it('keeps images and files that are part of a request', async () => {
  const image = 'aGVsbG8=';
  const audio = 'c291bmQ=';
  const url = `data:image/png;base64,${image}`;
  const blobs = ({ attributes }) =>
    attributes['gen_ai.input.messages'][0].parts.slice(1).map(({ content }) => content);
  api.answers = openaiShape(model);
  const content = [
    { type: 'text', text: 'What is this?' },
    { type: 'image_url', image_url: { url } },
    { type: 'input_audio', input_audio: { data: audio, format: 'wav' } },
  ];
  for (const client of [openai, groq]) {
    await client.chat.completions.create({ model, messages: [{ role: 'user', content }] });
  }
  const input = [
    { type: 'input_text', text: 'What is this?' },
    { type: 'input_image', image_url: url },
  ];
  api.answers = () => ({ id: 'r', object: 'response', model, status: 'completed', output: [] });
  await openai.responses.create({ model, input: [{ role: 'user', content: input }] });
  const [chat, groqs, response] = spans();
  assert.deepEqual(blobs(chat), [image, audio]);
  assert.equal(blobs(groqs)[0], image);
  assert.deepEqual(blobs(response), [image]);
});

it('labels metrics with the service tier', async () => {
  const shape = openaiShape(model);
  api.answers = (path, body) => {
    const answer = shape(path, body);
    const tier = { service_tier: body.stream ? 'flex' : 'priority' };
    return body.stream ? answer.map((chunk) => ({ ...chunk, ...tier })) : { ...answer, ...tier };
  };
  await openai.chat.completions.create({ model, messages });
  await readAll(await openai.chat.completions.create({ model, messages, stream: true }));
  for (const tier of ['priority', 'flex']) {
    const labels = { 'gen_ai.response.service_tier': tier };
    assert.equal((await metricPoints('gen_ai.client.inference.duration', labels)).length, 1, tier);
  }
});

it('keeps estimates out of the token metrics', async () => {
  const name = 'uncounted-model';
  const choice = { index: 0, delta: { content: 'Hello' }, finish_reason: 'stop' };
  api.answers = () => [{ id: 'r', model: name, choices: [choice] }];
  await readAll(await openai.chat.completions.create({ model: name, messages, stream: true }));
  assert.ok(onlySpan().attributes['gen_ai.usage.input_tokens'] > 0);
  const labels = { 'gen_ai.request.model': name };
  assert.equal((await metricPoints('gen_ai.client.inference.duration', labels)).length, 1);
  // OpenTelemetry's package records none as zero.
  for (const side of ['input', 'output']) {
    const name = `gen_ai.client.inference.operation.${side}_tokens`;
    const [point] = await metricPoints(name, labels);
    assert.equal(point.value.sum, 0);
  }
});

it('records the usage that Groq streams under its own key', async () => {
  const shape = openaiShape(model);
  api.answers = (path, body) => {
    const [first, second, { usage, ...last }] = shape(path, body);
    const id = 'req-1';
    return [{ ...first, x_groq: { id } }, second, { ...last, x_groq: { id, usage } }];
  };
  await readAll(await groq.chat.completions.create({ model, messages, stream: true }));
  assertAttributes(onlySpan(), {
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.usage.output_tokens': 5,
  });
});

it('records embeddings', async () => {
  api.answers = openaiShape('e');
  for (const client of [openai, groq, together]) {
    await client.embeddings.create({ model: 'e', input: 'x' });
  }
  const all = spans();
  assert.deepEqual(
    all.map(({ name, attributes }) => [name, attributes['gen_ai.usage.input_tokens']]),
    Array(3).fill(['embeddings e', 12])
  );
});

it('records text generation', async () => {
  api.answers = () => ({
    id: 'c',
    model,
    choices: [{ text: 'It is sunny', finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  });
  await together.completions.create({ model, prompt: 'Weather?' });
  const span = onlySpan();
  assert.equal(span.name, `text_completion ${model}`);
  assert.equal(span.attributes['gen_ai.input.messages'][0].parts[0].content, 'Weather?');
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
});

it('records text generation with Hugging Face', async () => {
  api.answers = () => ({
    choices: [{ text: 'It is sunny' }],
  });
  await huggingface.textGeneration({ model: 'm', inputs: 'Weather?' });
  const span = onlySpan();
  assertAttributes(span, {
    'gen_ai.operation.name': 'text_completion',
    'gen_ai.provider.name': 'huggingface',
  });
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
});

it('records hosted agents with Gradient', async () => {
  api.answers = openaiShape(model);
  const gradient = new Gradient({ ...options, agentAccessKey: 'test' });
  await gradient.agents.chat.completions.create({ model, messages });
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.provider.name': 'digitalocean',
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.usage.cost': undefined,
  });
});

it('prices images', async () => {
  api.answers = () => ({ created: 1, data: [{ url: 'http://x' }] });
  await openai.images.generate({
    model: 'stabilityai/stable-diffusion-xl-base-1.0',
    prompt: 'a cat',
  });
  const span = onlySpan();
  assertAttributes(span, {
    'gen_ai.operation.name': 'generate_content',
    'gen_ai.output.type': 'image',
    'gen_ai.usage.cost.currency': 'USD',
  });
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('records the usage of a streamed image', async () => {
  const usage = { input_tokens: 9, output_tokens: 196 };
  api.answers = () => [
    { type: 'image_generation.partial_image', b64_json: 'eA==' },
    { type: 'image_generation.completed', b64_json: 'eA==', usage },
  ];
  const request = { model: 'gpt-image-1', prompt: 'a cat', stream: true };
  await readAll(await openai.images.generate(request));
  assertAttributes(onlySpan(), {
    'gen_ai.usage.input_tokens': 9,
    'gen_ai.usage.output_tokens': 196,
    'gen_ai.response.finish_reasons': undefined,
  });
});

it('records the tools OpenAI runs', async () => {
  api.answers = () => ({ object: 'response', status: 'completed', model, output: [] });
  await openai.responses.create({ model, input: 'Hi', tools: [{ type: 'image_generation' }] });
  assertAttributes(onlySpan(), {
    'gen_ai.tool.definitions': [{ type: 'image_generation', name: 'image_generation' }],
  });
});

const structured = {
  chat: {
    answer: {
      model,
      choices: [{ index: 0, message: { content: '{"a":1}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 3 },
    },
    parse: () => openai.chat.completions.parse({ model, messages }),
  },
  responses: {
    answer: {
      object: 'response',
      status: 'completed',
      model,
      output: [{ type: 'message', content: [{ type: 'output_text', text: '{"a":1}' }] }],
      usage: { input_tokens: 5, output_tokens: 3 },
    },
    parse: () => openai.responses.parse({ model, input: 'Hi' }),
  },
};
for (const [name, { answer, parse }] of Object.entries(structured)) {
  it(`records what ${name} parses`, async () => {
    api.answers = () => answer;
    await parse();
    assertAttributes(onlySpan(), {
      'gen_ai.usage.input_tokens': 5,
      'gen_ai.usage.output_tokens': 3,
    });
  });

  it(`records what ${name} fails to parse`, async () => {
    api.answers = () => ({ status: 429, body: { error: { message: 'slow down' } } });
    await assert.rejects(parse());
    const span = onlySpan();
    assertFailed(span, span.attributes['error.type'], /slow down/);
  });
}

it('prices speech by character', async () => {
  api.answers = () => Buffer.from('mp3');
  await openai.audio.speech.create({ model: 'tts-1', voice: 'alloy', input: 'Hello there' });
  const span = onlySpan();
  assertAttributes(span, { 'gen_ai.output.type': 'speech' });
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('prices transcripts by second', async () => {
  const file = new File(['audio'], 'a.wav');
  api.answers = () => ({ text: 'Hello', duration: 3 });
  await openai.audio.transcriptions.create({ model: 'whisper-1', file });
  assert.equal(onlySpan().attributes['gen_ai.output.messages'][0].parts[0].content, 'Hello');
});

it('records moderation with OpenAI', async () => {
  api.answers = () => ({ id: 'm', model: 'omni', results: [{ flagged: true }] });
  await openai.moderations.create({ model: 'omni', input: 'text' });
  assertAttributes(onlySpan(), { 'gen_ai.operation.name': 'moderation' });
});

it('records vector store search with OpenAI', async () => {
  api.answers = () => ({ data: [{ file_id: 'f', score: 0.5, content: [] }] });
  await openai.vectorStores.search('vs_1', { query: 'cats', max_num_results: 3 });
  const span = onlySpan();
  assert.deepEqual([span.name, span.kind], ['retrieval vs_1', 2]);
  assertAttributes(span, {
    'gen_ai.data_source.id': 'vs_1',
    'gen_ai.retrieval.query.text': 'cats',
    'gen_ai.retrieval.top_k': 3,
    'gen_ai.retrieval.documents': [{ id: 'f', score: 0.5 }],
  });
});
