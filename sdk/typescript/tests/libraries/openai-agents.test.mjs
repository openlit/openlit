import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertAttributes, metricPoints, mockApi, require, spans } from '../harness.mjs';

const { Agent, OpenAIProvider, Runner, tool } = require('@openai/agents');
const { z } = require('zod');
const api = await mockApi();

it('records agents, tools and model calls as one tree', async () => {
  let calls = 0;
  const usage = {
    input_tokens: 12,
    output_tokens: 5,
    total_tokens: 17,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  api.answers = () => ({
    id: `r${calls}`,
    object: 'response',
    model: 'gpt-4o',
    status: 'completed',
    usage,
    output: calls++
      ? [
          {
            type: 'message',
            id: 'm',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'It is sunny', annotations: [] }],
          },
        ]
      : [
          {
            type: 'function_call',
            id: 'f',
            call_id: 'c1',
            name: 'weather',
            arguments: '{"city":"Paris"}',
            status: 'completed',
          },
        ],
  });
  const weather = tool({
    name: 'weather',
    description: 'Weather',
    parameters: z.object({ city: z.string() }),
    execute: async () => 'sunny',
  });
  const agent = new Agent({
    name: 'forecaster',
    instructions: 'Be brief',
    model: 'gpt-4o',
    tools: [weather],
  });
  const modelProvider = new OpenAIProvider({ apiKey: 'test', baseURL: `${api.url}/v1` });
  const result = await new Runner({ modelProvider }).run(agent, 'Weather in Paris?');
  assert.equal(result.finalOutput, 'It is sunny');

  const all = spans();
  const of = (operation) =>
    all.filter(({ attributes }) => attributes['gen_ai.operation.name'] === operation);
  const [chats, tools, agents] = [of('chat'), of('execute_tool'), of('invoke_agent')];
  assert.equal(chats.length, 2);
  assert.equal(tools.length, 1);
  assert.equal(agents.length, 1);
  for (const span of [...chats, ...tools]) assert.equal(span.parent, agents[0].id);
  assert.ok(chats[0].attributes['gen_ai.usage.cost'] > 0);
  assert.equal(tools[0].attributes['gen_ai.agent.name'], 'forecaster');
  const [run] = of('invoke_workflow');
  assert.equal(run.name, 'invoke_workflow');
  assert.equal(agents[0].parent, run.id);
  assert.equal(all.length, 5);
});

it('keeps agents that hand over in one workflow', async () => {
  const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
  let calls = 0;
  api.answers = () => ({
    id: `h${calls}`,
    object: 'response',
    model: 'gpt-4o',
    status: 'completed',
    usage: { ...usage, input_tokens_details: {}, output_tokens_details: {} },
    output: calls++
      ? [
          {
            type: 'message',
            id: 'm',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Sunny', annotations: [] }],
          },
        ]
      : [
          {
            type: 'function_call',
            id: 'f',
            call_id: 'c1',
            name: 'transfer_to_forecaster',
            arguments: '{}',
            status: 'completed',
          },
        ],
  });
  const forecaster = new Agent({ name: 'forecaster', model: 'gpt-4o' });
  const triage = Agent.create({ name: 'triage', model: 'gpt-4o', handoffs: [forecaster] });
  const modelProvider = new OpenAIProvider({ apiKey: 'test', baseURL: `${api.url}/v1` });
  const runner = new Runner({ modelProvider, workflowName: 'support', groupId: 'chat-1' });
  assert.equal((await runner.run(triage, 'Weather?')).finalOutput, 'Sunny');

  const all = spans();
  const roots = all.filter(({ parent }) => !parent);
  assert.deepEqual(
    roots.map(({ name }) => name),
    ['invoke_workflow support']
  );
  assertAttributes(roots[0], {
    'gen_ai.operation.name': 'invoke_workflow',
    'gen_ai.agent.name': 'support',
    'gen_ai.agent.invocation.root': true,
  });
  const agents = all.filter(({ name }) => name.startsWith('invoke_agent'));
  assert.deepEqual(
    agents.map(({ name, parent }) => [name, parent]),
    ['triage', 'forecaster'].map((name) => [`invoke_agent ${name}`, roots[0].id])
  );
  for (const { attributes } of all) assert.equal(attributes['gen_ai.conversation.id'], 'chat-1');
  const [duration] = await metricPoints('gen_ai.invoke_agent.duration', {
    'gen_ai.agent.name': 'support',
  });
  assert.equal(duration.attributes['gen_ai.operation.name'], 'invoke_workflow');
});
