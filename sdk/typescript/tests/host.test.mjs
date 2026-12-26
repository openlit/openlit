/** Metrics of the machine, with drivers' tools played by scripts. */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { internal, requireFromPackage } from './helpers.mjs';

const { MeterProvider, InMemoryMetricExporter, PeriodicExportingMetricReader } = requireFromPackage(
  '@opentelemetry/sdk-metrics'
);
const { collectGpuMetrics } = internal('instrumentation/gpu');
const { PATH } = process.env;
let folder;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'openlit-gpu-'));
  process.env.PATH = folder;
});
afterEach(() => {
  process.env.PATH = PATH;
  rmSync(folder, { recursive: true });
});

/** Install a command that prints something. */
function command(name, output) {
  const path = join(folder, name);
  writeFileSync(path, `#!/bin/sh\necho '${output}'\n`);
  chmodSync(path, 0o755);
}

/** What is reported, as `metric or metric/task: value`. */
async function collect() {
  const exporter = new InMemoryMetricExporter(1);
  const reader = new PeriodicExportingMetricReader({ exporter });
  const found = await collectGpuMetrics(new MeterProvider({ readers: [reader] }));
  await reader.forceFlush();
  await reader.shutdown();
  const points = exporter
    .getMetrics()
    .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap(({ metrics }) => metrics))
    .flatMap(({ descriptor, dataPoints }) =>
      dataPoints.map(({ attributes, value }) => ({ name: descriptor.name, attributes, value }))
    );
  const values = points.map(({ name, attributes, value }) => {
    const task = attributes['hw.gpu.task'];
    return [task ? `${name}/${task}` : name, value];
  });
  return { found, attributes: points[0]?.attributes, values: Object.fromEntries(values) };
}

it('reads NVIDIA GPUs, and leaves out what the driver cannot tell', async () => {
  command('nvidia-smi', 'GPU-1, Tesla T4, 50, 0, 25, 61, [N/A], 16384, 1024, 27.5');
  const { found, attributes, values } = await collect();
  assert.equal(found, true);
  assert.deepEqual(attributes, {
    'hw.type': 'gpu',
    'hw.id': 'GPU-1',
    'hw.name': 'Tesla T4',
    'hw.vendor': 'NVIDIA',
    'hw.gpu.task': 'general',
  });
  assert.deepEqual(values, {
    'hw.gpu.utilization/general': 0.5,
    'hw.gpu.utilization/encoder': 0,
    'hw.gpu.utilization/decoder': 0.25,
    'hw.temperature': 61,
    'hw.gpu.memory.limit': 16384 * 1024 ** 2,
    'hw.gpu.memory.usage': 1024 ** 3,
    'hw.power': 27.5,
  });
});

it('reads AMD GPUs', async () => {
  const card = {
    'Unique ID': '0x1',
    'Card series': 'MI300',
    'GPU use (%)': '50',
    'VRAM Total Memory (B)': '2048',
    'VRAM Total Used Memory (B)': '1024',
  };
  command('rocm-smi', JSON.stringify({ card0: card }));
  const { attributes, values } = await collect();
  assert.equal(attributes['hw.vendor'], 'AMD');
  assert.deepEqual(values, {
    'hw.gpu.utilization/general': 0.5,
    'hw.gpu.memory.limit': 2048,
    'hw.gpu.memory.usage': 1024,
  });
});

it('reports nothing without a GPU', async () => {
  assert.deepEqual(await collect(), { found: false, attributes: undefined, values: {} });
});

it('has the package for system metrics', () => {
  assert.equal(typeof requireFromPackage('@opentelemetry/host-metrics').HostMetrics, 'function');
});
