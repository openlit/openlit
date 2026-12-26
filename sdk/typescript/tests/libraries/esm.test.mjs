/** Libraries that are patched file by file, loaded with `import`. */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { messages, mockApi, openaiShape, spans } from '../harness.mjs';

const api = await mockApi();
api.answers = openaiShape('gpt-4o');

it('records LangChain', async () => {
  const { ChatOpenAI } = await import('@langchain/openai');
  const { createAgent } = await import('langchain');
  const configuration = { baseURL: `${api.url}/v1` };
  const model = new ChatOpenAI({ model: 'gpt-4o', apiKey: 'x', maxRetries: 0, configuration });
  await createAgent({ model, tools: [], name: 'esm' }).invoke({ messages });
  assert.deepEqual(
    spans().map(({ name }) => name),
    ['invoke_agent esm', 'chat gpt-4o']
  );
});

it('records Hugging Face', async () => {
  const { InferenceClient } = await import('@huggingface/inference');
  const client = new InferenceClient('hf_test', { endpointUrl: api.url });
  await client.chatCompletion({ model: 'm', messages });
  assert.equal(spans().length, 1);
});

it('records MCP', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = new McpServer({ name: 's', version: '1' });
  server.registerTool('ping', {}, async () => ({ content: [] }));
  const client = new Client({ name: 'c', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  await client.callTool({ name: 'ping' });
  assert.equal(spans().filter(({ name }) => name === 'tools/call ping').length, 2);
});
