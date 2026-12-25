// Run with the published gnani-ai installed in the consumer's node_modules.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { InMemorySpanExporter, SimpleSpanProcessor } = require('@opentelemetry/sdk-trace-base');
const Instrumentations = require('../../dist/instrumentation').default;
const Config = require('../../dist/config').default;

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
Config.updateConfig({ captureMessageContent: false, disableEvents: true, disableMetrics: true });
Instrumentations.availableInstrumentations.gnani.setTracerProvider(provider);

test('Prisma public factories and constructor produce one private span per REST call', async () => {
  const sdk = process.env.GNANI_TEST_ESM
    ? await import('gnani-ai')
    : require('gnani-ai');
  const fetch = async () => Response.json({ success: true, transcript: 'private phrase', request_id: 'id' });
  const opts = { apiKey: 'dummy', fetch };
  assert.ok(sdk.gnani instanceof sdk.Gnani);
  assert.ok(sdk.createGnani(opts) instanceof sdk.Gnani);
  for (const provider of [sdk.createGnani(opts), new sdk.Gnani(opts)]) {
    const result = await provider.transcription('prisma-v3.0').doGenerate({
      audio: new Uint8Array([1, 2]), mediaType: 'audio/wav',
    });
    assert.equal(result.text, 'private phrase');
  }
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.equal(span.name, 'speech_to_text prisma-v3.0');
    assert.equal(span.attributes['gen_ai.provider.name'], 'gnani');
    assert.equal(span.attributes['gen_ai.response.id'], 'id');
    assert.equal(span.attributes['gen_ai.usage.cost'], undefined);
    assert.doesNotMatch(JSON.stringify(span.attributes), /private|dummy/);
  }
});

test('the default instance observes content capture, errors and disable', async (t) => {
  const sdk = process.env.GNANI_TEST_ESM ? await import('gnani-ai') : require('gnani-ai');
  const previous = process.env.GNANI_API_KEY;
  process.env.GNANI_API_KEY = 'offline-only';
  t.after(() => { if (previous === undefined) delete process.env.GNANI_API_KEY; else process.env.GNANI_API_KEY = previous; });
  const response = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ success: true, transcript: 'test phrase' }));
  const model = sdk.gnani.transcriptionModel('prisma-v2.5');
  const input = { audio: new Uint8Array([0]), mediaType: 'audio/wav' };
  Config.captureMessageContent = true;
  const before = exporter.getFinishedSpans().length;
  await model.doGenerate(input);
  const span = exporter.getFinishedSpans()[before];
  assert.match(span.attributes['gen_ai.output.messages'], /test phrase/);
  response.mock.mockImplementation(async () => Response.json({ message: 'sensitive failure' }, { status: 403 }));
  await assert.rejects(model.doGenerate(input));
  const failed = exporter.getFinishedSpans()[before + 1];
  assert.equal(failed.status.code, 2);
  assert.doesNotMatch(JSON.stringify(failed.attributes), /sensitive failure|offline-only/);
  const instr = Instrumentations.availableInstrumentations.gnani;
  instr.disable();
  try {
    await assert.rejects(model.doGenerate(input));
    assert.equal(exporter.getFinishedSpans().length, before + 2);
  } finally { instr.enable(); Config.captureMessageContent = false; }
});

test('batch spans contain job metadata but no upload URLs', async () => {
  const sdk = process.env.GNANI_TEST_ESM ? await import('gnani-ai') : require('gnani-ai');
  const client = sdk.createGnani({ apiKey: 'dummy', fetch: async () =>
    Response.json({ job_id: 'job-1', status: 'CREATED' }) });
  const before = exporter.getFinishedSpans().length;
  assert.throws(() => client.stt.batch.create({config: {model:'prisma-v3.0'}}));
  const job = await client.stt.batch.create({ urls: ['https://example.org/file?signature=private'],
    config: { model: 'prisma-v3.0', language_code: 'en-IN' } });
  assert.equal(job.job_id, 'job-1');
  const span = exporter.getFinishedSpans()[before + 1];
  assert.equal(span.attributes['gnani.batch.status'], 'CREATED');
  assert.equal(span.attributes['gnani.batch.job.id'], 'job-1');
  assert.doesNotMatch(JSON.stringify(span.attributes), /example.org|signature/);
});

test('batch files reports its requested job ID when the response has no ID', async () => {
  const sdk = process.env.GNANI_TEST_ESM ? await import('gnani-ai') : require('gnani-ai');
  const client = sdk.createGnani({ apiKey: 'dummy', fetch: async () =>
    Response.json({ data: [], pagination: { has_more: false } }) });
  await client.stt.batch.files('known-job');
  assert.equal(exporter.getFinishedSpans().at(-1).attributes['gnani.batch.job.id'], 'known-job');
});

test('Timbre prices Unicode input on completion and never exports audio', async () => {
  const sdk = process.env.GNANI_TEST_ESM ? await import('gnani-ai') : require('gnani-ai');
  const input = { model: 'timbre-v3.0', text: 'Hi 👋', outputFormat: 'pcm' };
  const audio = Uint8Array.from([1, 2, 3, 4]);
  const fetch = async url => url.endsWith('/sse')
    ? new Response('event: complete\ndata: {"audio":"AQIDBA=="}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    : new Response(audio, { headers: { 'Content-Type': 'audio/pcm' } });
  const client = sdk.createGnani({ apiKey: 'unused', fetch });
  const before = exporter.getFinishedSpans().length;
  Config.pricingInfo = { audio: { 'timbre-v3.0': 1 } };
  try {
    const result = await client.speechModel(input.model).doGenerate(input);
    assert.deepEqual(result.audio, audio);
    const reader = (await client.tts.stream(input)).getReader();
    assert.deepEqual((await reader.read()).value, audio);
    assert.ok((await reader.read()).done);
    const spans = exporter.getFinishedSpans().slice(before);
    assert.deepEqual(spans.map(s => s.attributes['gnani.transport']), ['rest', 'sse']);
    for (const span of spans) {
      assert.equal(span.attributes['gen_ai.request.audio_voice'], 'Shivani');
      assert.equal(span.attributes['gen_ai.request.audio.language'], 'auto');
      assert.equal(span.attributes['gnani.tts.input.characters'], 4);
      assert.equal(span.attributes['gen_ai.usage.cost'], 0.004);
      assert.equal(span.attributes['gen_ai.usage.cost.currency'], 'USD');
      assert.doesNotMatch(JSON.stringify(span.attributes), /Hi|AQIDBA/);
    }
  } finally { Config.pricingInfo = {}; }
});
