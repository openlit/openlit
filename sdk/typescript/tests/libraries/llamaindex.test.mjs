import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  mockApi,
  onlySpan,
  openaiShape,
  readAll,
  require,
  spans,
  tracer,
} from '../harness.mjs';

const { agent } = require('@llamaindex/workflow');
const { openai } = require('@llamaindex/openai');
const { tool } = require('@llamaindex/core/tools');
const { BaseRetriever } = require('@llamaindex/core/retriever');
const { RetrieverQueryEngine } = require('@llamaindex/core/query-engine');
const { TextNode } = require('@llamaindex/core/schema');
const { getResponseSynthesizer } = require('@llamaindex/core/response-synthesizers');
const { Settings } = require('@llamaindex/core/global');
const { z } = require('zod');

const api = await mockApi();
const llm = openai({ model: 'gpt-4o', apiKey: 'test', baseURL: `${api.url}/v1`, maxRetries: 0 });
Settings.llm = llm;
const weather = tool({
  name: 'weather',
  description: 'Look up the weather',
  parameters: z.object({ city: z.string() }),
  execute: ({ city }) => {
    tracer.startSpan('lookup').end();
    return `Sunny in ${city}`;
  },
});
const shape = openaiShape('gpt-4o');
const chunk = (delta, finish_reason = null) => ({
  id: 'resp-1',
  created: 1,
  model: 'gpt-4o',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason }],
});
const toolCall = {
  index: 0,
  id: 'call-1',
  type: 'function',
  function: { name: 'weather', arguments: '{"city":"Paris"}' },
};
api.answers = (path, body) =>
  body.tools && body.messages.at(-1).role !== 'tool'
    ? [chunk({ role: 'assistant', tool_calls: [toolCall] }), chunk({}, 'tool_calls')]
    : shape(path, { ...body, tools: undefined });

const forecaster = () =>
  agent({
    name: 'forecaster',
    description: 'Forecasts',
    llm,
    tools: [weather],
    systemPrompt: 'Be brief',
  });

const runs = {
  run: (input) => forecaster().run(input),
  runStream: (input) => readAll(forecaster().runStream(input)),
};
for (const [name, run] of Object.entries(runs)) {
  it(`records an agent as one tree with ${name}()`, async () => {
    await run('Weather in Paris?');
    const [root, ...rest] = spans();
    assert.equal(root.name, 'invoke_agent forecaster');
    assertAttributes(root, {
      'gen_ai.agent.invocation.root': true,
      'gen_ai.output.messages': [
        { role: 'assistant', parts: [{ type: 'text', content: 'It is sunny' }] },
      ],
    });
    const used = rest.find(({ name }) => name === 'execute_tool weather');
    // Several start within one tick of the clock.
    const tree = rest.map((span) => [span.name, span.parent === root.id ? 'agent' : 'tool']).sort();
    assert.deepEqual(tree, [
      ['chat gpt-4o', 'agent'],
      ['chat gpt-4o', 'agent'],
      ['execute_tool weather', 'agent'],
      ['lookup', 'tool'],
    ]);
    assert.equal(rest.find(({ name }) => name === 'lookup').parent, used.id);
    assertAttributes(used, {
      'gen_ai.tool.call.id': 'call-1',
      'gen_ai.tool.call.arguments': { city: 'Paris' },
      'gen_ai.tool.call.result': { value: 'Sunny in Paris' },
    });
  });
}

it('records a tool used without an agent', async () => {
  await weather.call({ city: 'Rome' });
  const [used, lookup] = spans();
  assertAttributes(used, {
    'gen_ai.tool.name': 'weather',
    'gen_ai.tool.call.result': { value: 'Sunny in Rome' },
  });
  assert.equal(lookup.parent, used.id);
});

class Docs extends BaseRetriever {
  async _retrieve() {
    return [{ node: new TextNode({ id_: 'd-1', text: 'Paris is sunny' }), score: 0.5 }];
  }
}

it('records a retriever', async () => {
  await new Docs().retrieve('sun');
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'retrieval',
    'gen_ai.data_source.id': 'Docs',
    'gen_ai.retrieval.query.text': 'sun',
    'gen_ai.retrieval.documents': [{ id: 'd-1', score: 0.5 }],
  });
});

it('puts a query engine around its search and its model', async () => {
  const engine = new RetrieverQueryEngine(new Docs(), getResponseSynthesizer('compact', { llm }));
  await engine.query({ query: 'Weather in Paris?' });
  const [workflow, ...rest] = spans();
  assert.equal(workflow.name, 'invoke_workflow RetrieverQueryEngine');
  assertAttributes(workflow, {
    'gen_ai.output.messages': [
      { role: 'assistant', parts: [{ type: 'text', content: 'It is sunny' }] },
    ],
  });
  assert.deepEqual(
    rest.map((span) => [span.name, span.parent]),
    [
      ['retrieval', workflow.id],
      ['chat gpt-4o', workflow.id],
    ]
  );
});
