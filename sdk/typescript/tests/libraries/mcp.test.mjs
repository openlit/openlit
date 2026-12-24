import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  assertAttributes,
  assertFailed,
  metricNames,
  metricPoints,
  require,
  spans,
  tracer,
} from '../harness.mjs';

const { z } = require('zod');

/** Each version of the SDK: a client connected to a server with one tool. */
const versions = {
  1: {
    client: require('@modelcontextprotocol/sdk/client/index.js').Client,
    server: require('@modelcontextprotocol/sdk/server/mcp.js').McpServer,
    transport: require('@modelcontextprotocol/sdk/inMemory.js').InMemoryTransport,
  },
  2: {
    client: require('@modelcontextprotocol/client').Client,
    server: require('@modelcontextprotocol/server').McpServer,
    transport: require('@modelcontextprotocol/client').InMemoryTransport,
  },
};

for (const [version, { client: Client, server: McpServer, transport }] of Object.entries(
  versions
)) {
  it(`joins client and server in one trace with version ${version}`, async () => {
    const server = new McpServer({ name: 'weather', version: '1' });
    server.registerTool(
      'forecast',
      { description: 'Weather', inputSchema: z.object({ city: z.string() }) },
      async ({ city }) => {
        tracer.startSpan('lookup').end();
        if (city === 'Atlantis') return { isError: true, content: [{ type: 'text', text: 'no' }] };
        return { content: [{ type: 'text', text: 'sunny' }] };
      }
    );
    const client = new Client({ name: 'app', version: '1' });
    const [near, far] = transport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    await client.callTool({ name: 'forecast', arguments: { city: 'Paris' } });
    await client.callTool({ name: 'forecast', arguments: { city: 'Atlantis' } });
    await client.close();

    const calls = spans().filter(({ name }) => name === 'tools/call forecast');
    // Which of the two ends first is up to the transport.
    const [requests, answers] = [2, 1].map((kind) => calls.filter((span) => span.kind === kind));
    assert.deepEqual([requests.length, answers.length], [2, 2]);
    const [request, failed] = requests;
    const [answer] = answers;
    assert.deepEqual(
      answers.map(({ parent }) => parent),
      requests.map(({ id }) => id)
    );
    const [lookup] = spans().filter(({ name }) => name === 'lookup');
    assert.equal(lookup.parent, answer.id);
    for (const span of [request, answer]) {
      assertAttributes(span, {
        'mcp.method.name': 'tools/call',
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'forecast',
        'gen_ai.tool.call.arguments': { city: 'Paris' },
        'gen_ai.tool.call.result': { parts: [{ type: 'text', content: 'sunny' }] },
      });
    }
    assertAttributes(failed, {
      'error.type': '_OTHER',
      'gen_ai.tool.call.result': { parts: [{ type: 'text', content: 'no' }] },
    });
    assert.equal(failed.status.code, 2);
  });
}

for (const version of [1, 2]) {
  it(`tells a client's mistakes from a server's errors with version ${version}`, async () => {
    const { client: Client, server: McpServer, transport } = versions[version];
    const server = new McpServer({ name: 'weather', version: '1' });
    server.registerPrompt('broken', {}, async () => {
      throw new Error('no idea');
    });
    const client = new Client({ name: 'app', version: '1' });
    const [near, far] = transport.createLinkedPair();
    await Promise.all([server.connect(far), client.connect(near)]);
    await assert.rejects(client.getPrompt({ name: 'missing' }));
    await assert.rejects(client.getPrompt({ name: 'broken' }));
    await client.close();

    const of = (kind, name) =>
      spans().find((span) => span.kind === kind && span.name === `prompts/get ${name}`);
    const mistake = of(1, 'missing');
    assertAttributes(mistake, { 'rpc.status_code': '-32602', 'error.type': undefined });
    assert.equal(mistake.status.code, 0);
    assertFailed(of(2, 'missing'), '-32602', /missing/);
    assertFailed(of(1, 'broken'), 'Error', /no idea/);
    assertFailed(of(2, 'broken'), '-32603', /no idea/);
    const failed = await metricPoints('mcp.client.operation.duration', { 'error.type': '-32602' });
    assert.ok(failed.length);
  });
}

it('describes a tool on the span a framework has for it', async () => {
  const { client: Client, server: McpServer, transport } = versions[1];
  const server = new McpServer({ name: 'weather', version: '1' });
  server.registerTool('forecast', {}, async () => ({ content: [] }));
  const client = new Client({ name: 'app', version: '1' });
  const [near, far] = transport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const attributes = { 'gen_ai.operation.name': 'execute_tool' };
  await tracer.startActiveSpan('execute_tool forecast', { attributes }, async (span) => {
    await client.callTool({ name: 'forecast' });
    span.end();
  });
  const outer = spans().find(({ name }) => name === 'execute_tool forecast');
  assertAttributes(outer, { 'mcp.method.name': 'tools/call' });
  const inner = spans().filter(({ name }) => name === 'tools/call forecast');
  assert.deepEqual(
    inner.map(({ kind, parent }) => [kind, parent]),
    [[1, outer.id]]
  );
});

it('records metrics', async () => {
  const names = await metricNames();
  assert.ok(names.has('mcp.client.operation.duration'));
  assert.ok(names.has('mcp.server.operation.duration'));
});
