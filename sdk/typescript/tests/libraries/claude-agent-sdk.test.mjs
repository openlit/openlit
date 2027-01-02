import assert from 'node:assert/strict';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertAttributes, spans } from '../harness.mjs';

const { query } = await import('@anthropic-ai/claude-agent-sdk');
const pathToClaudeCodeExecutable = fileURLToPath(
  new URL('../fixtures/claude.cjs', import.meta.url)
);

it('records an agent, its sub-agent and their tools as one tree', async () => {
  const messages = [];
  const options = {
    pathToClaudeCodeExecutable,
    model: 'claude-opus-4-1',
    systemPrompt: 'Be brief',
    agents: { scout: { description: 'Looks around', prompt: 'You look' } },
  };
  for await (const message of query({ prompt: 'Weather in Paris?', options })) {
    messages.push(message);
  }
  assert.ok(messages.some(({ type }) => type === 'result'));

  const all = spans();
  const named = (name) => all.filter((span) => span.name === name);
  const [root] = named('invoke_agent claude-agent-sdk');
  const [agentTool] = named('execute_tool Agent');
  const [scout] = named('invoke_agent scout');
  const [read] = named('execute_tool Read');
  assert.equal(all.length, 8);
  assert.equal(root.parent, undefined);
  assert.equal(agentTool.parent, root.id);
  assert.equal(scout.parent, agentTool.id);
  assert.equal(read.parent, scout.id);
  assert.deepEqual(
    named('chat claude-opus-4-1').map(({ parent }) => parent),
    [root.id, scout.id, scout.id, root.id]
  );
  assertAttributes(root, {
    'gen_ai.conversation.id': 's-1',
    'gen_ai.usage.input_tokens': 120,
    'gen_ai.usage.cache_read.input_tokens': 90,
    'gen_ai.usage.cache_write.input_tokens': 20,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.usage.cost': 0.25,
    'gen_ai.agent.invocation.root': true,
  });
  assertAttributes(scout, { 'gen_ai.agent.description': 'Looks around' });
  assert.equal(read.attributes['gen_ai.tool.call.result'].value, 'text of a');
  assert.equal(root.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
  // Claude Code reports tokens for the whole run, so its responses have none.
  for (const { attributes } of named('chat claude-opus-4-1')) {
    assert.equal(attributes['gen_ai.usage.cost'], undefined);
  }
});

it('leaves out cached tokens that were not reported', async () => {
  const env = { ...process.env, NO_CACHE_COUNTS: '1' };
  for await (const _ of query({ prompt: 'Hi', options: { pathToClaudeCodeExecutable, env } }));

  const root = spans().find(({ name }) => name === 'invoke_agent claude-agent-sdk');
  assertAttributes(root, { 'gen_ai.usage.input_tokens': 10 });
  assert.equal(root.attributes['gen_ai.usage.cache_read.input_tokens'], undefined);
  assert.equal(root.attributes['gen_ai.usage.cache_write.input_tokens'], undefined);
});
