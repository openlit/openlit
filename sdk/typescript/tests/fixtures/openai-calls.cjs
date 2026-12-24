module.exports = async function calls(OpenAI) {
  const client = new OpenAI({ apiKey: 'test', baseURL: `${process.env.API}/v1`, maxRetries: 0 });
  const messages = [
    { role: 'system', content: 'Be brief' },
    { role: 'user', content: 'Weather?' },
  ];
  const tools = [
    { type: 'function', function: { name: 'weather', parameters: { type: 'object' } } },
  ];
  await client.chat.completions.create({ model: 'gpt-4o', messages, tools, service_tier: 'auto' });
  const stream = await client.chat.completions.create({ model: 'gpt-4o', messages, stream: true });
  let text = '';
  for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? '';
  if (text !== 'Sunny day') throw new Error(`stream changed: ${text}`);
  await client.embeddings.create({ model: 'text-embedding-3-small', input: 'x' });
  await client.responses.create({ model: 'gpt-4o', input: 'Weather?' });
  const [left, right] = (
    await client.responses.create({ model: 'gpt-4o', input: 'Weather?', stream: true })
  ).tee();
  for (const branch of [left, right]) for await (const _ of branch);
  await client.chat.completions.create({ model: 'missing', messages }).catch(() => {});
};
