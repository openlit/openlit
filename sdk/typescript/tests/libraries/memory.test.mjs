import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  metricNames,
  mockApi,
  onlySpan,
  readAll,
  require,
  spans,
} from '../harness.mjs';

const { MemoryClient } = require('mem0ai');
const { Letta } = require('@letta-ai/letta-client');
const Firecrawl = require('@mendable/firecrawl-js').default;
const api = await mockApi();

it('records Mem0', async () => {
  api.answers = (path) =>
    path.includes('ping')
      ? { status: 'ok', org_id: 'o', project_id: 'p' }
      : { results: [{ id: 'm-1', memory: 'Likes sun', score: 0.9 }] };
  const client = new MemoryClient({ apiKey: 'test', host: api.url });
  await client.add([{ role: 'user', content: 'I like sun' }], { userId: 'u' });
  await client.search('weather', { filters: { user_id: 'u' } });
  await client.delete('m-1');
  const [add, search, remove] = spans();
  assert.equal(add.name, 'upsert_memory');
  assertAttributes(search, {
    'gen_ai.operation.name': 'search_memory',
    'gen_ai.provider.name': 'mem0',
    'gen_ai.memory.query.text': 'weather',
    'gen_ai.memory.record.count': 1,
    'gen_ai.memory.records': [{ id: 'm-1', content: 'Likes sun', score: 0.9 }],
    'server.address': '127.0.0.1',
  });
  assertAttributes(remove, {
    'gen_ai.operation.name': 'delete_memory',
    'gen_ai.memory.record.id': 'm-1',
  });
  assert.ok((await metricNames()).has('gen_ai.client.operation.duration'));
});

const letta = new Letta({ apiKey: 'test', baseURL: api.url, maxRetries: 0 });
const reply = [
  { message_type: 'reasoning_message', id: 'm-1', reasoning: 'Look it up' },
  {
    message_type: 'tool_call_message',
    id: 'm-2',
    tool_call: { name: 'weather', arguments: '{"city":"Paris"}', tool_call_id: 'c-1' },
  },
  { message_type: 'tool_return_message', id: 'm-3', tool_call_id: 'c-1', tool_return: 'Sunny' },
  { message_type: 'assistant_message', id: 'm-4', content: 'It is sunny' },
];
const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };
const expected = {
  'gen_ai.operation.name': 'invoke_agent',
  'gen_ai.provider.name': 'letta',
  'gen_ai.agent.id': 'agent-1',
  'gen_ai.usage.input_tokens': 12,
  'gen_ai.usage.output_tokens': 5,
  'gen_ai.response.finish_reasons': ['stop'],
};
const kinds = (span) => {
  const [answer, ...rest] = span.attributes['gen_ai.output.messages'];
  assert.equal(rest.length, 0);
  return answer.parts.map(({ type }) => type);
};
const answers = ['reasoning', 'tool_call', 'tool_call_response', 'text'];

it('records a Letta agent', async () => {
  api.answers = () => ({ messages: reply, usage, stop_reason: { stop_reason: 'end_turn' } });
  await letta.agents.messages.create('agent-1', { input: 'Weather in Paris?' });
  const span = onlySpan();
  assertAttributes(span, expected);
  assert.equal(span.kind, 2);
  assert.deepEqual(kinds(span), answers);
});

it('records a streamed Letta conversation', async () => {
  api.answers = () => [
    ...reply,
    { message_type: 'stop_reason', stop_reason: 'end_turn' },
    { message_type: 'usage_statistics', ...usage },
  ];
  const stream = await letta.conversations.messages.create('conv-1', {
    agent_id: 'agent-1',
    input: 'Weather in Paris?',
    streaming: true,
  });
  await readAll(stream);
  const span = onlySpan();
  assertAttributes(span, { ...expected, 'gen_ai.conversation.id': 'conv-1' });
  assert.deepEqual(kinds(span), answers);
});

it("records a Letta agent's memory", async () => {
  api.answers = () => ({ count: 1, results: [{ id: 'p-1', content: 'Likes sun' }] });
  await letta.agents.passages.search('agent-1', { query: 'sun' });
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'search_memory',
    'gen_ai.agent.id': 'agent-1',
    'gen_ai.memory.query.text': 'sun',
    'gen_ai.memory.records': [{ id: 'p-1', content: 'Likes sun' }],
  });
});

it('records Firecrawl without page sources or credentials', async () => {
  api.answers = () => ({ success: true, data: { markdown: '# Hi', rawHtml: '<h1>Hi</h1>' } });
  const app = new Firecrawl({ apiKey: 'test', apiUrl: api.url });
  await app.scrape('https://example.com', { formats: ['markdown'], headers: { cookie: 'secret' } });
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': 'firecrawl_scrape',
    'gen_ai.tool.type': 'extension',
    'gen_ai.tool.call.arguments': { url: 'https://example.com', formats: ['markdown'] },
    'gen_ai.tool.call.result': { value: { markdown: '# Hi' } },
  });
});
