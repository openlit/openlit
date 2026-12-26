import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  assertChat,
  messages,
  metricPoints,
  mockApi,
  onlySpan,
  openaiShape,
  readAll,
  require,
  spans,
  tracer,
} from '../harness.mjs';

const { ChatOpenAI } = require('@langchain/openai');
const { ChatPromptTemplate } = require('@langchain/core/prompts');
const { StringOutputParser } = require('@langchain/core/output_parsers');
const { BaseRetriever } = require('@langchain/core/retrievers');
const { tool } = require('@langchain/core/tools');
const {
  StateGraph,
  MessagesAnnotation,
  interrupt,
  MemorySaver,
  Command,
} = require('@langchain/langgraph');
const { createReactAgent } = require('@langchain/langgraph/prebuilt');
const { createAgent } = require('langchain');
const { z } = require('zod');

const api = await mockApi();
const model = new ChatOpenAI({
  model: 'gpt-4o',
  apiKey: 'test',
  maxRetries: 0,
  configuration: { baseURL: `${api.url}/v1` },
});
const expected = { provider: 'openai', model: 'gpt-4o' };
const weather = tool(
  async ({ city }) => {
    tracer.startSpan('lookup').end();
    return `Sunny in ${city}`;
  },
  { name: 'weather', description: 'Weather', schema: z.object({ city: z.string() }) }
);
const shape = openaiShape('gpt-4o-2024');
/** Asks for the tool first, and answers once it has the result. */
const agentApi = (path, body) => {
  const done = body.messages.at(-1).role === 'tool';
  // Graphs replace a message that has the id of an earlier one.
  const id = `resp-${body.messages.length}`;
  return { ...shape(path, done ? { ...body, tools: undefined } : body), id };
};
const named = (name) => spans().filter((span) => span.name === name);

it('records a model once, though its client is recorded too', async () => {
  api.answers = shape;
  const answer = await model.invoke(messages);
  assert.equal(answer.content, 'It is sunny');
  const span = onlySpan();
  assertChat(span, expected);
  assert.equal(span.attributes['gen_ai.response.model'], 'gpt-4o-2024');
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('records a streamed answer', async () => {
  api.answers = shape;
  await readAll(await model.stream(messages));
  assertChat(onlySpan(), { ...expected, streamed: true });
});

it('puts a chain around what it runs', async () => {
  api.answers = shape;
  const prompt = ChatPromptTemplate.fromMessages([['human', 'Weather in {city}?']]);
  const chain = prompt.pipe(model).pipe(new StringOutputParser());
  assert.equal(await chain.invoke({ city: 'Paris' }), 'It is sunny');
  const pieces = await readAll(await chain.stream({ city: 'Paris' }));
  assert.equal(pieces.join(''), 'It is sunny');
  const all = spans();
  assert.deepEqual(
    all.map(({ name }) => name),
    ['invoke_workflow', 'chat gpt-4o', 'invoke_workflow', 'chat gpt-4o']
  );
  assert.equal(all[1].parent, all[0].id);
  assert.equal(all[3].parent, all[2].id);
  for (const { attributes } of [all[0], all[2]]) {
    assert.deepEqual(attributes['gen_ai.output.messages'], [
      { role: 'assistant', parts: [{ type: 'text', content: 'It is sunny' }] },
    ]);
  }
});

it('records a retriever', async () => {
  class Docs extends BaseRetriever {
    lc_namespace = ['test'];
    async _getRelevantDocuments() {
      return [{ id: 'd-1', pageContent: 'text', metadata: { score: 0.5 } }];
    }
  }
  await new Docs().invoke('sun');
  // It runs in the app, unlike a search at a provider.
  assert.deepEqual([onlySpan().name, onlySpan().kind], ['retrieval', 0]);
  const [duration] = await metricPoints('gen_ai.retrieval.duration');
  assert.deepEqual(Object.keys(duration.attributes), ['gen_ai.operation.name']);
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'retrieval',
    'gen_ai.data_source.id': 'Docs',
    'gen_ai.retrieval.query.text': 'sun',
    'gen_ai.retrieval.documents': [{ id: 'd-1', score: 0.5 }],
  });
});

const agents = {
  createAgent: () => createAgent({ model, tools: [weather], name: 'forecaster' }),
  createReactAgent: () => createReactAgent({ llm: model, tools: [weather], name: 'forecaster' }),
};
for (const [name, create] of Object.entries(agents)) {
  it(`records an agent made with ${name} as one tree`, async () => {
    api.answers = agentApi;
    const input = { messages: [{ role: 'user', content: 'Weather in Paris?' }] };
    const config = { configurable: { thread_id: 't-1' } };
    const state = await create().invoke(input, config);
    assert.equal(state.messages.at(-1).content, 'It is sunny');

    const [agent, ...rest] = spans();
    assert.equal(agent.name, 'invoke_agent forecaster');
    assertAttributes(agent, {
      'gen_ai.conversation.id': 't-1',
      'gen_ai.agent.invocation.root': true,
      'gen_ai.output.messages': [
        { role: 'assistant', parts: [{ type: 'text', content: 'It is sunny' }] },
      ],
    });
    assert.deepEqual(
      rest.map((span) => span.name),
      ['chat gpt-4o', 'execute_tool weather', 'lookup', 'chat gpt-4o']
    );
    const [asked, used, lookup, answered] = rest;
    assert.deepEqual([asked.parent, used.parent, answered.parent], Array(3).fill(agent.id));
    assert.equal(lookup.parent, used.id);
    assertAttributes(used, {
      'gen_ai.agent.name': 'forecaster',
      'gen_ai.tool.call.id': 'call-1',
      'gen_ai.tool.call.arguments': { city: 'Paris' },
      'gen_ai.tool.call.result': { value: 'Sunny in Paris' },
      'gen_ai.conversation.id': 't-1',
    });
  });
}

it('gives an agent inside a tool a span of its own', async () => {
  api.answers = agentApi;
  const inner = createAgent({ model, tools: [], name: 'inner' });
  const ask = tool(async () => (await inner.invoke({ messages })).messages.at(-1).content, {
    name: 'weather',
    description: 'Ask',
    schema: z.object({ city: z.string() }),
  });
  await createAgent({ model, tools: [ask], name: 'outer' }).invoke({ messages });
  const [used] = named('execute_tool weather');
  const [agent] = named('invoke_agent inner');
  assert.equal(agent.parent, used.id);
  assert.equal(named('invoke_agent outer').length, 1);
});

it('records a graph as a workflow, streamed and with subgraphs', async () => {
  api.answers = shape;
  const step = async (state) => ({ messages: [await model.invoke(state.messages)] });
  const graph = () => new StateGraph(MessagesAnnotation).addNode('step', step);
  const inner = graph().addEdge('__start__', 'step').compile();
  const outer = new StateGraph(MessagesAnnotation)
    .addNode('inner', inner)
    .addEdge('__start__', 'inner')
    .compile({ name: 'report' });
  await readAll(await outer.stream({ messages }));
  const [workflow, chat] = spans();
  assert.equal(spans().length, 2);
  assert.equal(workflow.name, 'invoke_workflow report');
  assert.equal(workflow.attributes['gen_ai.agent.name'], 'report');
  assert.equal(workflow.kind, 0);
  assert.equal(chat.parent, workflow.id);
  const [message] = workflow.attributes['gen_ai.output.messages'];
  assert.equal(message.parts[0].content, 'It is sunny');
});

it('does not take waiting for a person as an error', async () => {
  api.answers = agentApi;
  const confirm = tool(async () => interrupt('Sure?'), {
    name: 'weather',
    description: 'Confirm',
    schema: z.object({ city: z.string() }),
  });
  const agent = createAgent({
    model,
    tools: [confirm],
    name: 'a',
    checkpointer: new MemorySaver(),
  });
  const config = { configurable: { thread_id: 't-2' } };
  await agent.invoke({ messages }, config);
  await agent.invoke(new Command({ resume: 'yes' }), config);
  const tools = named('execute_tool weather');
  assert.equal(tools.length, 2);
  assert.ok(spans().every(({ status }) => status.code !== 2));
  assert.deepEqual(tools[1].attributes['gen_ai.tool.call.result'], { value: 'yes' });
});
