import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertAttributes, spans } from '../harness.mjs';

const { generateText, streamText, tool, stepCountIs, isStepCount } = await import('ai');
const { MockLanguageModelV4 } = await import('ai/test');
const { z } = await import('zod');

const usage = {
  inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};
const finish = (unified) => ({ unified, raw: unified });

it('records the agent loop with its model and tool calls', async () => {
  let calls = 0;
  const model = new MockLanguageModelV4({
    provider: 'openai',
    modelId: 'gpt-4o',
    doGenerate: async () =>
      calls++
        ? {
            content: [{ type: 'text', text: 'It is sunny' }],
            finishReason: finish('stop'),
            usage,
            warnings: [],
          }
        : {
            content: [
              {
                type: 'tool-call',
                toolCallId: 'c1',
                toolName: 'weather',
                input: '{"city":"Paris"}',
              },
            ],
            finishReason: finish('tool-calls'),
            usage,
            warnings: [],
          },
  });
  const { text } = await generateText({
    model,
    prompt: 'Weather in Paris?',
    stopWhen: (isStepCount ?? stepCountIs)(3),
    tools: {
      weather: tool({ inputSchema: z.object({ city: z.string() }), execute: async () => 'sunny' }),
    },
  });
  assert.equal(text, 'It is sunny');
  const all = spans();
  const chats = all.filter(({ attributes }) => attributes['gen_ai.operation.name'] === 'chat');
  const called = all.find(
    ({ attributes }) => attributes['gen_ai.operation.name'] === 'execute_tool'
  );
  assert.equal(chats.length, 2);
  assert.ok(all.some(({ name }) => name === 'invoke_agent'));
  assertAttributes(chats[0], { 'gen_ai.response.finish_reasons': ['tool_call'] });
  assert.ok(called);
  assertAttributes(chats[0], { 'gen_ai.provider.name': 'openai', 'gen_ai.usage.input_tokens': 12 });
  assert.ok(chats[0].attributes['gen_ai.usage.cost'] > 0);
  assert.deepEqual(called.attributes['gen_ai.tool.call.result'], { value: 'sunny' });
});

it('records a streamed answer', async () => {
  const chunks = [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: 'It is ' },
    { type: 'text-delta', id: 't', delta: 'sunny' },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: finish('stop'), usage },
  ];
  const model = new MockLanguageModelV4({
    provider: 'openai',
    modelId: 'gpt-4o',
    doStream: async () => ({ stream: ReadableStream.from(chunks) }),
  });
  assert.equal(await streamText({ model, prompt: 'Weather in Paris?' }).text, 'It is sunny');
  const chat = spans().find(({ attributes }) => attributes['gen_ai.operation.name'] === 'chat');
  assertAttributes(chat, {
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.response.finish_reasons': ['stop'],
  });
  assert.equal(chat.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
});
