/**
 * GPU metrics from the tools that come with NVIDIA's and AMD's drivers.
 *
 * Names and units are those of the OpenTelemetry hardware conventions, as in the
 * Python SDK and the OpenLIT GPU collector.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { diag, type Attributes, type MeterProvider, type Observable } from '@opentelemetry/api';
import {
  ATTR_HW_GPU_TASK,
  ATTR_HW_ID,
  ATTR_HW_NAME,
  ATTR_HW_TYPE,
  ATTR_HW_VENDOR,
  METRIC_HW_FAN_SPEED_RATIO,
  METRIC_HW_GPU_MEMORY_LIMIT,
  METRIC_HW_GPU_MEMORY_USAGE,
  METRIC_HW_GPU_UTILIZATION,
  METRIC_HW_POWER,
  METRIC_HW_TEMPERATURE,
} from '../semconv';

const run = promisify(execFile);
const MEBIBYTE = 1024 * 1024;

/** A reading, or undefined when the driver cannot tell and says "[N/A]". */
type Reading = [metric: string, value: number | undefined, task?: string];

interface Gpu {
  id: string;
  name: string;
  readings: Reading[];
}

interface Vendor {
  name: string;
  command: string;
  args: string[];
  parse(output: string): Gpu[];
}

function number(value: unknown, scale = 1): number | undefined {
  const parsed = Number.parseFloat(String(value));
  return Number.isFinite(parsed) ? parsed * scale : undefined;
}

export const NVIDIA: Vendor = {
  name: 'NVIDIA',
  command: 'nvidia-smi',
  args: [
    '--query-gpu=uuid,name,utilization.gpu,utilization.encoder,utilization.decoder,' +
      'temperature.gpu,fan.speed,memory.total,memory.used,power.draw',
    '--format=csv,noheader,nounits',
  ],
  parse: (output) =>
    output
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => {
        const [id = '', name = '', ...values] = line.split(',').map((value) => value.trim());
        const [general, encoder, decoder, temperature, fan, limit, usage, power] = values;
        return {
          id,
          name,
          readings: [
            [METRIC_HW_GPU_UTILIZATION, number(general, 0.01), 'general'],
            [METRIC_HW_GPU_UTILIZATION, number(encoder, 0.01), 'encoder'],
            [METRIC_HW_GPU_UTILIZATION, number(decoder, 0.01), 'decoder'],
            [METRIC_HW_TEMPERATURE, number(temperature)],
            [METRIC_HW_FAN_SPEED_RATIO, number(fan, 0.01)],
            [METRIC_HW_GPU_MEMORY_LIMIT, number(limit, MEBIBYTE)],
            [METRIC_HW_GPU_MEMORY_USAGE, number(usage, MEBIBYTE)],
            [METRIC_HW_POWER, number(power)],
          ],
        };
      }),
};

export const AMD: Vendor = {
  name: 'AMD',
  command: 'rocm-smi',
  args: [
    '--showuniqueid',
    '--showproductname',
    '--showuse',
    '--showmeminfo',
    'vram',
    '--showtemp',
    '--showfan',
    '--showpower',
    '--json',
  ],
  parse: (output) =>
    Object.entries(JSON.parse(output) as Record<string, Record<string, string>>)
      .filter(([card]) => card.startsWith('card'))
      .map(([card, data]) => ({
        id: data['Unique ID'] ?? card,
        name: data['Card series'] ?? data['Card Series'] ?? data['Card SKU'] ?? card,
        readings: [
          [METRIC_HW_GPU_UTILIZATION, number(data['GPU use (%)'], 0.01), 'general'],
          [METRIC_HW_TEMPERATURE, number(data['Temperature (Sensor edge) (C)'])],
          [METRIC_HW_FAN_SPEED_RATIO, number(data['Fan speed (%)'], 0.01)],
          [METRIC_HW_GPU_MEMORY_LIMIT, number(data['VRAM Total Memory (B)'])],
          [METRIC_HW_GPU_MEMORY_USAGE, number(data['VRAM Total Used Memory (B)'])],
          [
            METRIC_HW_POWER,
            number(
              data['Average Graphics Package Power (W)'] ??
                data['Current Socket Graphics Package Power (W)']
            ),
          ],
        ],
      })),
};

async function read({ command, args, parse }: Vendor): Promise<Gpu[]> {
  const { stdout } = await run(command, args, { timeout: 10_000, windowsHide: true });
  return parse(stdout);
}

/** Start reporting GPU metrics. Gives false when there is no GPU. */
export async function collectGpuMetrics(meterProvider: MeterProvider): Promise<boolean> {
  for (const vendor of [NVIDIA, AMD]) {
    try {
      if (!(await read(vendor)).length) continue;
    } catch (error) {
      diag.debug(`openlit: no GPU found through ${vendor.command}`, error);
      continue;
    }
    report(vendor, meterProvider);
    return true;
  }
  diag.info('openlit: no GPU found; not collecting GPU metrics');
  return false;
}

function report(vendor: Vendor, meterProvider: MeterProvider): void {
  const meter = meterProvider.getMeter('openlit.instrumentation.gpu');
  const instruments = new Map<string, Observable>();
  for (const [name, unit] of [
    [METRIC_HW_GPU_UTILIZATION, '1'],
    [METRIC_HW_TEMPERATURE, 'Cel'],
    [METRIC_HW_FAN_SPEED_RATIO, '1'],
    [METRIC_HW_POWER, 'W'],
  ] as const) {
    instruments.set(name, meter.createObservableGauge(name, { unit }));
  }
  for (const name of [METRIC_HW_GPU_MEMORY_LIMIT, METRIC_HW_GPU_MEMORY_USAGE]) {
    instruments.set(name, meter.createObservableUpDownCounter(name, { unit: 'By' }));
  }
  meter.addBatchObservableCallback(
    async (result) => {
      for (const gpu of await read(vendor)) {
        const attributes: Attributes = {
          [ATTR_HW_TYPE]: 'gpu',
          [ATTR_HW_ID]: gpu.id,
          [ATTR_HW_NAME]: gpu.name,
          [ATTR_HW_VENDOR]: vendor.name,
        };
        for (const [metric, value, task] of gpu.readings) {
          if (value === undefined) continue;
          result.observe(instruments.get(metric)!, value, {
            ...attributes,
            ...(task && { [ATTR_HW_GPU_TASK]: task }),
          });
        }
      }
    },
    [...instruments.values()]
  );
}
