/** Turning OpenLIT on, off and on again, in processes of their own. */
import assert from 'node:assert/strict';
import { after, beforeEach, it } from 'node:test';
import { exportedMetrics, exportedSpans, exportTo, run, startServer } from './helpers.mjs';

const answer = {
  id: 'r',
  object: 'chat.completion',
  model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hi' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

const server = await startServer((path) => (path.includes('chat') ? answer : {}));
after(() => server.close());
beforeEach(() => (server.requests.length = 0));
const env = { ...exportTo(server), API: server.url };

it('records again after a shutdown, each call once, and nothing in between', async () => {
  const { code, errors } = await run('lifecycle.cjs', { env });
  assert.equal(code, 0, errors);
  const names = exportedSpans(server.requests)
    .map(({ name }) => name)
    .filter((name) => name.startsWith('chat'));
  assert.deepEqual(names, ['chat first', 'chat second']);
  assert.ok(exportedMetrics(server.requests)['gen_ai.client.inference.duration']);
});

it('sends header values as they are', async () => {
  await run('lifecycle.cjs', { env });
  const [first] = server.requests.filter(({ path }) => path === '/v1/traces');
  assert.equal(first.headers['x-key'], 'a,b%41');
});

it('does nothing when OpenTelemetry is off', async () => {
  const { code, errors } = await run('lifecycle.cjs', {
    env: { ...env, OTEL_SDK_DISABLED: 'true' },
  });
  assert.equal(code, 0, errors);
  const paths = server.requests.map(({ path }) => path);
  assert.deepEqual(paths, Array(3).fill('/v1/chat/completions'));
});

it('sends to an endpoint as it was given', async () => {
  await run('lifecycle.cjs', {
    env: { ...env, OTEL_EXPORTER_OTLP_ENDPOINT: `${server.url}/v1/traces` },
  });
  assert.ok(server.requests.some(({ path }) => path === '/v1/traces/v1/traces'));
});
