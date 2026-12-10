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
