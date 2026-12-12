// Import only the subpath. Its default client is private to the package.
const assert = require('node:assert/strict');
const test = require('node:test');
const { writeFile, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { NodeTracerProvider } = require('@opentelemetry/sdk-trace-node');
const { SimpleSpanProcessor, InMemorySpanExporter } = require('@opentelemetry/sdk-trace-base');
const Config = require('../../dist/config').default;
const Instrumentations = require('../../dist/instrumentation').default;
const { isTracingSuppressed } = require('@opentelemetry/core');
const { context } = require('@opentelemetry/api');
const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
Config.updateConfig({ captureMessageContent: false, disableEvents: true, disableMetrics: true });
Instrumentations.availableInstrumentations.gnani.setTracerProvider(provider);

test('local batch files do not leak signed transfer URLs through HTTP instrumentation', async (t) => {
  const { createLocalBatchJob } = process.env.GNANI_TEST_ESM ? await import('gnani-ai/node') : require('gnani-ai/node');
  const dir = await mkdtemp(join(tmpdir(), 'gnani-openlit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'recording.wav');
  await writeFile(path, Buffer.alloc(48));
  process.env.GNANI_API_KEY = 'offline-only';
  let suppressed = false;
  t.mock.method(globalThis, 'fetch', async () => {
    suppressed = isTracingSuppressed(context.active());
    return Response.json({ job_id: '1', status: 'CREATED' });
  });
  const job = await createLocalBatchJob({ path, config: { model: 'prisma-v2.5', language_code: 'en-IN' } });
  assert.equal(job.job_id, '1');
  assert.equal(suppressed, true);
  const [span] = exporter.getFinishedSpans();
  assert.equal(span.attributes['gnani.batch.job.id'], '1');
});

test('custom endpoint and signed upload, including disable after import', async (t) => {
  const sdk = process.env.GNANI_TEST_ESM ? await import('gnani-ai') : require('gnani-ai');
  const { createLocalBatchJob } = process.env.GNANI_TEST_ESM ? await import('gnani-ai/node') : require('gnani-ai/node');
  const dir = await mkdtemp(join(tmpdir(), 'gnani-openlit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'input.wav');
  await writeFile(path, '');
  await require('node:fs/promises').truncate(path, 10 * 1024 * 1024 + 1);
  const suppressed = [];
  const fetch = async (url, init) => {
    suppressed.push(isTracingSuppressed(context.active()));
    if (init.method === 'PUT') return new Response(null, { status: 200 });
    return Response.json({ job_id: 'job', status: 'CREATED', uploads: [{ url: 'https://storage.invalid/?signature=private' }] });
  };
  const client = sdk.createGnani({ apiKey: 'unused', baseURL: 'https://custom.invalid:8443', fetch });
  const options = { path, provider: client, config: { model: 'prisma-v2.5', language_code: 'en-IN' } };
  const before = exporter.getFinishedSpans().length;
  const job = await createLocalBatchJob(options);
  assert.equal(job.uploadMethod, 'presigned');
  assert.deepEqual(suppressed, [true, true]);
  const [span] = exporter.getFinishedSpans().slice(before);
  assert.equal(span.attributes['server.address'], 'custom.invalid');
  assert.equal(span.attributes['server.port'], 8443);
  assert.doesNotMatch(JSON.stringify(span.attributes), /storage|signature/);
  const instrumentation = Instrumentations.availableInstrumentations.gnani;
  instrumentation.disable();
  try {
    await createLocalBatchJob(options);
    assert.equal(exporter.getFinishedSpans().length, before + 1);
  } finally { instrumentation.enable(); }
});
