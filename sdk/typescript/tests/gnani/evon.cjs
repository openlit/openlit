const assert = require('node:assert/strict');
const { test } = require('node:test');
const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const Instrumentations = require('../../dist/instrumentation').default;
const Config = require('../../dist/config').default;
const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
Config.updateConfig({ captureMessageContent: false, disableMetrics: true, disableEvents: true });
Config.pricingInfo = { chat: { 'evon-v3.5': { promptPrice: 1, completionPrice: 2 } } };
Instrumentations.setup(provider);

test('Evon preserves OpenAI response helpers, tooling, streaming usage and early abort', async () => {
  const { OpenAI } = process.env.GNANI_TEST_ESM ? await import('openai') : require('openai');
  const usage = { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 };
  const base = { id: 'test', model: 'evon-v3.5' };
  const client = new OpenAI({ apiKey: 'dummy', baseURL: 'https://api.vachana.ai/v1', fetch: async (_, init) => {
    if (JSON.parse(init.body).stream) {
      const frames = [{ ...base, choices: [{ index: 0, delta: { content: 'answer', reasoning: 'private' }, finish_reason: 'stop' }] },
        { ...base, choices: [], usage }].map(c => 'data: ' + JSON.stringify(c) + '\n\n').join('');
      return new Response(frames + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
    }
    return Response.json({ ...base, usage, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant',
      reasoning: 'private', tool_calls: [{ id: 'call', type: 'function', function: { name: 'lookup', arguments: '{}' } }] } }] });
  } });
  const input = { model: 'evon-v3.5', messages: [{ role: 'user', content: 'private prompt' }] };
  const { data } = await client.chat.completions.create({ ...input, stream: false }).withResponse();
  assert.equal(data.choices[0].message.tool_calls[0].function.name, 'lookup');
  const stream = await client.chat.completions.create({ ...input, stream: true });
  const chunks = []; for await (const part of stream) chunks.push(part);
  assert.equal(chunks.length, 2);
  const early = await client.chat.completions.create({ ...input, stream: true });
  early.controller.abort();
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 3);
  assert.equal(spans[0].attributes['gnani.response.tool_calls'], 1);
  for (const span of spans.slice(0, 2)) {
    assert.equal(span.attributes['gen_ai.provider.name'], 'gnani');
    assert.deepEqual(span.attributes['gen_ai.response.finish_reasons'], ['stop']);
    assert.equal(span.attributes['gen_ai.usage.cost'], 0.015);
    assert.doesNotMatch(JSON.stringify(span.attributes), /private/);
  }
  assert.equal(spans[2].attributes['gen_ai.usage.cost'], undefined);
});

test('provider opt-outs and exact-host detection do not route a lookalike to Gnani', async () => {
  const { OpenAI } = process.env.GNANI_TEST_ESM ? await import('openai') : require('openai');
  const body = { id: 'r', model: 'evon-v3.5', choices: [{index: 0, message: {role: 'assistant', content: 'hello'}, finish_reason: 'stop'}] };
  const run = baseURL => new OpenAI({ apiKey: 'dummy', baseURL, fetch: async () => Response.json(body) })
    .chat.completions.create({model: body.model, stream: false, messages: [{role: 'user', content:'hello'}]});
  Config.disabledInstrumentors = ['openai'];
  try {
    const before = exporter.getFinishedSpans().length;
    await run('https://api.vachana.ai.example/v1');
    assert.equal(exporter.getFinishedSpans().length, before);
    await run('https://api.vachana.ai/v1');
    assert.equal(exporter.getFinishedSpans().at(-1).attributes['gen_ai.provider.name'], 'gnani');
    Config.disabledInstrumentors = ['gnani'];
    await run('https://api.vachana.ai/v1');
    assert.equal(exporter.getFinishedSpans().length, before + 1);
  } finally { Config.disabledInstrumentors = []; }
});
