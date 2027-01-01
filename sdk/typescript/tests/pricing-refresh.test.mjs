/** Remote price tables need not contain chat models. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { internal, startServer } from './helpers.mjs';

const { Pricing } = internal('pricing');

for (const [table, expected] of [
  [{ embeddings: { 'custom-embedding': 0.25 } }, 0.5],
  [{ chat: {}, embeddings: { 'custom-embedding': 0.25 } }, 0.5],
  [{ embeddings: {} }, 2],
  [{ unrelated: { 'custom-embedding': 0.25 } }, 2],
  [{ embeddings: 'invalid' }, 2],
  [{}, 2],
]) {
  it(`refreshes pricing from ${JSON.stringify(table)}`, async () => {
    const prices = new Pricing();
    prices.set({ embeddings: { 'custom-embedding': 1 } });
    const server = await startServer(() => table);
    try {
      // Await the refresh directly instead of racing the background loader.
      await prices.refresh(server.url);
      assert.equal(prices.embedding(['custom-embedding'], 2000), expected);
    } finally {
      server.close();
    }
  });
}

it('retains current prices when the remote endpoint returns an HTTP error', async () => {
  const prices = new Pricing();
  prices.set({ embeddings: { 'custom-embedding': 1 } });
  const server = await startServer(() => ({
    status: 500,
    body: { embeddings: { 'custom-embedding': 0.25 } },
  }));
  try {
    await prices.refresh(server.url);
    assert.equal(prices.embedding(['custom-embedding'], 2000), 2);
  } finally {
    server.close();
  }
});
