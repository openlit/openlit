/** OpenLIT: OpenTelemetry instrumentation for LLMs, agents and vector databases. */
import {
  createNoopMeter,
  diag,
  DiagConsoleLogger,
  DiagLogLevel,
  type MeterProvider,
} from '@opentelemetry/api';
import { TelemetryHandler } from '@opentelemetry/genai-util';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { resolveOptions, type OpenLITOptions } from './config';
import { agentVersion, attributes, session } from './context';
import { hookImports } from './loader';
import { configureBuiltIn } from './native';
import { pricing } from './pricing';
import { OpenLITSpanProcessor } from './processor';
import * as providers from './providers';
import { Redactor } from './redact';
import * as registry from './registry';
import { GEN_AI_USAGE_COST } from './semconv';
import { startTrace, trace, TracedSpan } from './trace';
import { extendUpstream } from './upstream';
import { version } from './version';

export { agentVersion, attributes, session, startTrace, trace, TracedSpan };
export type { OpenLITOptions } from './config';

const COST_BUCKETS = [1e-5, 1e-4, 1e-3, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 50, 100];

// On the global object, as an app can end up with this package loaded twice.
const STARTED = Symbol.for('openlit.started');
interface Started {
  owned: providers.Flushable[];
  release: (() => void)[];
}
const state = globalThis as { [STARTED]?: Started };
let flushesAtExit = false;

/**
 * Start OpenLIT. Call it once, before the app loads the libraries to record, or run
 * the app with `node --import openlit/register`.
 *
 * Anything left out is read from the environment. OpenTelemetry providers the app
 * has already set up are reused. `OTEL_SDK_DISABLED=true` turns everything off.
 *
 * After `shutdown()` it can be called again, for a fresh start.
 */
export function init(given: OpenLITOptions = {}): void {
  if (process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === 'true') return;
  if (state[STARTED]) {
    // An app started with openlit/register may well keep its own init().
    if (Object.keys(given).length) {
      diag.warn('openlit: already started; ignoring the options of this init()');
    }
    return;
  }
  const started: Started = (state[STARTED] = { owned: [], release: [] });
  if (!process.env.OTEL_LOG_LEVEL) diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);
  try {
    start(resolveOptions(given), started);
  } catch (error) {
    // The app matters more than what we record about it.
    diag.error('openlit: could not start', error);
  }
}

function start(options: OpenLITOptions, { owned, release }: Started): void {
  const disabled = new Set((options.disabledInstrumentors ?? []).map(registry.canonicalName));
  for (const name of disabled) {
    if (!registry.isKnown(name)) diag.warn(`openlit: unknown instrumentor "${name}"`);
  }

  configureBuiltIn(disabled);
  providers.configureExporter(options.otlpEndpoint, options.otlpHeaders);
  const resource = providers.buildResource(options.serviceName, options.environment);

  let meterProvider: MeterProvider = { getMeter: createNoopMeter };
  if (!options.disableMetrics) {
    const metrics = providers.setupMeterProvider(resource);
    if (metrics.owned) owned.push(metrics.owned);
    release.push(metrics.release);
    meterProvider = options.customMetricsAttributes
      ? providers.withAttributes(metrics.provider, options.customMetricsAttributes)
      : metrics.provider;
  }

  const redact = options.redactContent;
  const processor = new OpenLITSpanProcessor({
    pricing,
    customAttributes: options.customAttributes,
    costHistogram: meterProvider.getMeter('openlit').createHistogram(GEN_AI_USAGE_COST, {
      unit: 'USD',
      description: 'Cost of model calls.',
      advice: { explicitBucketBoundaries: COST_BUCKETS },
    }),
    captureContent: options.captureMessageContent,
    maxContentLength: options.maxContentLength,
    estimateTokens: !options.disableTokenEstimates,
    handler: new TelemetryHandler({
      instrumentationName: 'openlit',
      instrumentationVersion: version,
      meterProvider,
      diag,
    }),
    redactor: redact ? new Redactor(redact === true ? {} : redact) : undefined,
  });
  const tracing = providers.setupTracerProvider(resource, !options.disableBatch, processor);
  if (tracing.owned) owned.push(tracing.owned);
  release.push(tracing.release);

  extendUpstream(tracing.provider);
  pricing.load(options.pricingJson);
  hookImports(registry.LIBRARIES);
  const active = registry.instrument(disabled, {
    tracerProvider: tracing.provider,
    meterProvider,
    // Our processor takes the content out again when it is not wanted. It has to see
    // the prompt first, to fingerprint it. Without our processor, record none.
    captureContent: tracing.extended ? 'span_only' : 'no_content',
    captureDbParameters: options.captureDbParameters,
  });
  patchGiven(options.instrumentations, active);
  if (!options.disableMetrics) collectHostMetrics(options, meterProvider);
  // What is still in a batch would be lost when a script ends.
  if (owned.length && !flushesAtExit) {
    flushesAtExit = true;
    process.once('beforeExit', () => void flush());
  }
}

/** Patch the libraries the app passed to `init()`. */
function patchGiven(
  given: Record<string, unknown> = {},
  active: Map<string, Instrumentation>
): void {
  for (const [name, exports] of Object.entries(given)) {
    const instrumentation = active.get(registry.canonicalName(name));
    if (!instrumentation) {
      diag.warn(`openlit: no active instrumentation called "${name}"`);
    } else if ('patchModule' in instrumentation) {
      (instrumentation as { patchModule(exports: unknown): void }).patchModule(exports);
    } else {
      const { _modules: modules = [] } = instrumentation as unknown as {
        _modules?: { patch?(exports: unknown): unknown }[];
      };
      for (const module of modules) module.patch?.(exports);
    }
  }
}

function collectHostMetrics(options: OpenLITOptions, meterProvider: MeterProvider): void {
  // Loaded only here, as few apps want them.
  if (options.collectSystemMetrics) {
    const { HostMetrics } = require('@opentelemetry/host-metrics');
    new HostMetrics({ meterProvider }).start();
  }
  if (options.collectSystemMetrics || options.collectGpuStats) {
    const { collectGpuMetrics } = require('./instrumentation/gpu');
    void collectGpuMetrics(meterProvider);
  }
}

/** Send everything recorded so far. */
export async function flush(): Promise<void> {
  await Promise.allSettled((state[STARTED]?.owned ?? []).map((provider) => provider.forceFlush()));
}

/** Send everything and stop. Await this before `process.exit()`. */
export async function shutdown(): Promise<void> {
  const { owned = [], release = [] } = state[STARTED] ?? {};
  // First, so that an init() that does not wait for this gets providers of its own.
  delete state[STARTED];
  for (const undo of release) undo();
  await Promise.allSettled(owned.map((provider) => provider.shutdown()));
}

const openlit = {
  init,
  attributes,
  session,
  agentVersion,
  startTrace,
  trace,
  flush,
  shutdown,
};
export default openlit;
