import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertAttributes,
  assertFailed,
  messages,
  metricNames,
  metricPoints,
  mockApi,
  onlySpan,
  readAll,
  require,
  spans,
} from '../harness.mjs';

const { default: Anthropic } = require('@anthropic-ai/sdk');
const api = await mockApi();
const client = new Anthropic({ apiKey: 'test', baseURL: api.url, maxRetries: 0 });
const request = {
  model: 'claude-opus-4-1',
  max_tokens: 50,
  system: 'Be brief',
  messages: messages.slice(1),
};
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90 };
const message = {
  id: 'msg-1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-4-1',
  stop_reason: 'end_turn',
};

function check(span) {
  assert.equal(span.name, 'chat claude-opus-4-1');
  assertAttributes(span, {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'anthropic',
    'gen_ai.usage.input_tokens': 100,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.usage.cache_read.input_tokens': 90,
  });
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
  assert.match(span.attributes['openlit.agent.version_hash'], /^[0-9a-f]{16}$/);
  assert.equal(span.attributes['gen_ai.input.messages'][0].parts[0].content, 'Weather in Paris?');
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
}

it('records messages once', async () => {
  api.answers = () => ({ ...message, content: [{ type: 'text', text: 'It is sunny' }], usage });
  await client.messages.create(request);
  check(onlySpan());
});

const streamed = [
  {
    type: 'message_start',
    message: {
      ...message,
      content: [],
      stop_reason: null,
      usage: { ...usage, output_tokens: 1 },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'It is sunny' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];

it('records streams once', async () => {
  api.answers = () => streamed;
  await readAll(await client.messages.create({ ...request, stream: true }));
  check(onlySpan());
});

it('says why a call failed', async () => {
  const error = { type: 'error', error: { type: 'overloaded_error', message: 'too busy' } };
  api.answers = () => ({ status: 529, body: error });
  await assert.rejects(client.messages.create(request));
  assertFailed(onlySpan(), onlySpan().attributes['error.type'], /too busy/);
});

it('keeps what a failed stream had sent', async () => {
  const error = { type: 'error', error: { type: 'overloaded_error', message: 'too busy' } };
  api.answers = () => [...streamed.slice(0, 3), streamed[4], error];
  const stream = await client.messages.create({ ...request, stream: true });
  await assert.rejects(readAll(stream), /too busy/);
  const span = onlySpan();
  assertFailed(span, span.attributes['error.type'], /too busy/);
  assertAttributes(span, {
    'gen_ai.usage.input_tokens': 100,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.response.finish_reasons': ['stop'],
  });
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('tells when the app stopped reading', async () => {
  // Without the end, as an abort can come too late to miss it.
  api.answers = () => streamed.slice(0, 3);
  const stop = {
    left: async (stream) => {
      for await (const event of stream) if (event.type === 'content_block_delta') break;
    },
    aborted: async (stream) => {
      for await (const event of stream) {
        if (event.type === 'content_block_delta') stream.controller.abort();
      }
    },
  };
  for (const [way, read] of Object.entries(stop)) {
    await read(await client.messages.create({ ...request, stream: true }));
    const span = spans().at(-1);
    assert.deepEqual(span.attributes['gen_ai.response.finish_reasons'], ['interrupted'], way);
    const [answer] = span.attributes['gen_ai.output.messages'];
    assert.equal(answer.finish_reason, 'interrupted');
    assert.equal(answer.parts[0].content, 'It is sunny');
    assert.equal(span.status.code, 0);
  }
});

it('times the chunks of a stream that have output', async () => {
  const count = async (name) =>
    (await metricPoints(`gen_ai.client.inference.${name}`)).reduce(
      (sum, { value }) => sum + value.count,
      0
    );
  const names = ['time_to_first_chunk', 'time_per_output_chunk'];
  const before = [await count(names[0]), await count(names[1])];
  api.answers = () => [...streamed.slice(0, 3), streamed[2], ...streamed.slice(3)];
  await readAll(await client.messages.create({ ...request, stream: true }));
  assert.deepEqual([await count(names[0]), await count(names[1])], [before[0] + 1, before[1] + 1]);
  assert.ok(onlySpan().attributes['gen_ai.response.time_to_first_chunk'] > 0);
});

it('records metrics the client does not', async () => {
  const names = await metricNames();
  assert.ok(names.has('gen_ai.client.inference.duration'));
  assert.ok(names.has('gen_ai.client.inference.usage.input_tokens'));
});

describe('prices what stays in the cache for an hour', () => {
  const cached = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 2000,
    cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 1000 },
  };
  const answers = {
    whole: { ...message, content: [{ type: 'text', text: 'Hi' }], usage: cached },
    streamed: [
      { type: 'message_start', message: { ...message, content: [], usage: cached } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
      { type: 'message_stop' },
    ],
  };
  for (const [name, answer] of Object.entries(answers)) {
    it(name, async () => {
      api.answers = () => answer;
      const stream = name === 'streamed';
      const result = await client.messages.create({ ...request, model: 'claude-opus-5-6', stream });
      if (stream) await readAll(result);
      const { attributes } = onlySpan();
      assert.ok(Math.abs(attributes['gen_ai.usage.cost'] - 0.013) < 1e-9);
      assert.ok(!Object.keys(attributes).some((key) => key.startsWith('openlit.internal')));
    });
  }
});

it('records parallel tool calls, and helpers that stream or give the raw response', async () => {
  const use = (index, city) => [
    {
      type: 'content_block_start',
      index,
      content_block: { type: 'tool_use', id: `call-${index}`, name: 'weather', input: {} },
    },
    {
      type: 'content_block_delta',
      index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify({ city }) },
    },
    { type: 'content_block_stop', index },
  ];
  api.answers = () => [streamed[0], ...use(0, 'Oslo'), ...use(1, 'Rome'), ...streamed.slice(4)];
  const { response } = await client.messages.stream(request).withResponse();
  assert.equal(response.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const calls = onlySpan().attributes['gen_ai.output.messages'][0].parts;
  assert.deepEqual(
    calls.map((call) => [call.id, call.arguments.city]),
    [
      ['call-0', 'Oslo'],
      ['call-1', 'Rome'],
    ]
  );
});
