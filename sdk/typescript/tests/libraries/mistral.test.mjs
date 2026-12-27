import { it } from 'node:test';
import { Mistral } from '@mistralai/mistralai';
import { assertChat, messages, mockApi, onlySpan, openaiShape, readAll } from '../harness.mjs';

const model = 'mistral-large-latest';
const api = await mockApi();
api.answers = openaiShape(model);
const client = new Mistral({ apiKey: 'test', serverURL: api.url });

it('records chat', async () => {
  await client.chat.complete({ model, messages });
  assertChat(onlySpan(), { provider: 'mistral', model });
});

it('records streams', async () => {
  await readAll(await client.chat.stream({ model, messages }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assertChat(onlySpan(), { provider: 'mistral', model });
});
