#!/usr/bin/env node
/** Stands in for Claude Code: answers the SDK over stdin and stdout. */
const base = { session_id: 's-1', uuid: '00000000-0000-0000-0000-000000000000' };
const send = (message) => process.stdout.write(`${JSON.stringify({ ...base, ...message })}\n`);
const assistant = (id, content, rest = {}) =>
  send({
    type: 'assistant',
    parent_tool_use_id: null,
    message: { id, role: 'assistant', model: 'claude-opus-4-1', content, stop_reason: null },
    ...rest,
  });
const result = (tool_use_id, content, rest = {}) =>
  send({
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id, content }] },
    ...rest,
  });

function answer() {
  send({ type: 'system', subtype: 'init', model: 'claude-opus-4-1', tools: [], mcp_servers: [] });
  assistant('m-1', [
    {
      type: 'tool_use',
      id: 't-1',
      name: 'Agent',
      input: { subagent_type: 'scout', prompt: 'Look' },
    },
  ]);
  const inside = { parent_tool_use_id: 't-1' };
  assistant('m-2', [{ type: 'tool_use', id: 't-2', name: 'Read', input: { path: 'a' } }], inside);
  result('t-2', 'text of a', inside);
  assistant('m-3', [{ type: 'text', text: 'Found it' }], inside);
  result('t-1', [{ type: 'text', text: 'Found it' }]);
  assistant('m-4', [{ type: 'text', text: 'It is sunny' }]);
  send({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'It is sunny',
    stop_reason: 'end_turn',
    total_cost_usd: 0.25,
    usage: {
      input_tokens: 10,
      output_tokens: 5,
      ...(!process.env.NO_CACHE_COUNTS && {
        cache_read_input_tokens: 90,
        cache_creation_input_tokens: 20,
      }),
    },
  });
}

let rest = '';
let answered = false;
process.stdin.on('data', (data) => {
  const lines = (rest + data).split('\n');
  rest = lines.pop();
  for (const line of lines.filter(Boolean)) {
    const message = JSON.parse(line);
    if (message.type === 'control_request') {
      const { request_id } = message;
      const response = { subtype: 'success', request_id, response: {} };
      send({ type: 'control_response', response });
    } else if (message.type === 'user' && !answered) {
      answered = true;
      answer();
    }
  }
});
process.stdin.on('end', () => {
  if (!answered) answer();
  process.exit(0);
});
