import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertAttributes, metricPoints, mockApi, openaiShape, spans } from '../harness.mjs';

const { Agent, tool } = await import('@strands-agents/sdk');
const { OpenAIModel } = await import('@strands-agents/sdk/models/openai');
const { z } = await import('zod');
const api = await mockApi();

it('records agents, tools and model calls as one tree, each once', async () => {
  const chunk = (delta, finish_reason = null, rest = {}) => ({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'gpt-4o',
    choices: [{ index: 0, delta, finish_reason }],
    ...rest,
  });
  let calls = 0;
  const answer = openaiShape('gpt-4o');
  api.answers = (path, body) =>
    calls++
      ? answer(path, body)
      : [
          chunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'c1',
                type: 'function',
                function: { name: 'weather', arguments: '{"city":"Paris"}' },
              },
            ],
          }),
          chunk({}, 'tool_calls', {
            usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
          }),
        ];
  const agent = new Agent({
    name: 'forecaster',
    model: new OpenAIModel({
      api: 'chat',
      modelId: 'gpt-4o',
      apiKey: 'test',
      clientConfig: { baseURL: `${api.url}/v1` },
    }),
    systemPrompt: 'Be brief',
    printer: false,
    tools: [
      tool({
        name: 'weather',
        description: 'Weather',
        inputSchema: z.object({ city: z.string() }),
        callback: () => 'sunny',
      }),
    ],
  });
  await agent.invoke('Weather in Paris?');
  const all = spans();
  const of = (operation) =>
    all.filter(({ attributes }) => attributes['gen_ai.operation.name'] === operation);
  const [root] = of('invoke_agent');
  assert.equal(of('invoke_agent').length, 1);
  assert.equal(of('chat').length, 2);
  assert.equal(of('execute_tool').length, 1);
  assert.equal(new Set(all.filter((span) => !span.parent).map(({ id }) => id)).size, 1);
  assertAttributes(root, {
    'gen_ai.agent.name': 'forecaster',
    'gen_ai.usage.total_tokens': undefined,
    'gen_ai.provider.name': 'openai',
    'gen_ai.system_instructions': [{ type: 'text', content: 'Be brief' }],
    system_prompt: undefined,
    name: undefined,
  });
  assert.equal(of('chat')[0].name, 'chat gpt-4o');
  assert.equal(of('chat')[0].kind, 2);
  assertAttributes(of('chat')[0], {
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.request.model': 'gpt-4o',
    'gen_ai.provider.name': 'openai',
    'gen_ai.response.finish_reasons': ['tool_call'],
    'server.address': '127.0.0.1',
  });
  assertAttributes(of('execute_tool')[0], { 'gen_ai.input.messages': undefined });
  const durations = await metricPoints('gen_ai.client.inference.duration');
  assert.equal(
    durations.reduce((sum, { value }) => sum + value.count, 0),
    2
  );
  assert.ok(of('chat')[0].attributes['gen_ai.usage.cost'] > 0);
  assert.ok(of('chat')[0].attributes['gen_ai.input.messages']);
});
