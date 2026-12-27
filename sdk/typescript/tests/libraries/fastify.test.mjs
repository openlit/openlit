import assert from 'node:assert/strict';
import { it } from 'node:test';
import { openlit, require, spans } from '../harness.mjs';

it('records a Fastify request, with what its handler does beneath it', async () => {
  const app = require('fastify')();
  app.get('/ask/:id', async () => {
    return openlit.startTrace('answer', () => ({ ok: true }));
  });
  const response = await app.inject('/ask/1');
  await app.close();
  assert.deepEqual(response.json(), { ok: true });
  const request = spans().find(({ attributes }) => attributes['http.route'] === '/ask/:id');
  const answer = spans().find(({ name }) => name === 'answer');
  assert.ok(request, 'no span for the request');
  const byId = new Map(spans().map((span) => [span.id, span]));
  let parent = byId.get(answer.parent);
  while (parent && parent.id !== request.id) parent = byId.get(parent.parent);
  assert.ok(parent, 'the answer is not part of the request');
});
