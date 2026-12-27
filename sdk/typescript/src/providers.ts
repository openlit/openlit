/** Sets up the OpenTelemetry providers, or joins the ones the app already has. */
import {
  context,
  diag,
  metrics,
  propagation,
  trace,
  type Attributes,
  type Meter,
  type MeterProvider,
  type ProxyTracerProvider,
  type TracerProvider,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  CompositePropagator,
  W3CBaggagePropagator,
  W3CTraceContextPropagator,
} from '@opentelemetry/core';
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
  type Resource,
} from '@opentelemetry/resources';
import {
  ConsoleMetricExporter,
  MeterProvider as SdkMeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from '@opentelemetry/sdk-metrics';
import {
  BatchSpanProcessor,
  ConsoleSpanExporter,
  SimpleSpanProcessor,
  TracerProvider as SdkTracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import {
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_SERVICE_NAME,
  ATTR_TELEMETRY_DISTRO_NAME,
  ATTR_TELEMETRY_DISTRO_VERSION,
} from '@opentelemetry/semantic-conventions';
import { addSpanProcessor, removeSpanProcessor } from './upstream';
import { version } from './version';

export interface Flushable {
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** Describe this service. Arguments win over `OTEL_RESOURCE_ATTRIBUTES`. */
export function buildResource(serviceName?: string, environment?: string): Resource {
  const detected = detectResources({ detectors: [envDetector] });
  const found = detected.attributes;
  return defaultResource()
    .merge(detected)
    .merge(
      resourceFromAttributes({
        [ATTR_SERVICE_NAME]: serviceName ?? found[ATTR_SERVICE_NAME] ?? 'default',
        [ATTR_DEPLOYMENT_ENVIRONMENT_NAME]:
          environment ?? found[ATTR_DEPLOYMENT_ENVIRONMENT_NAME] ?? 'default',
        [ATTR_TELEMETRY_DISTRO_NAME]: 'openlit',
        [ATTR_TELEMETRY_DISTRO_VERSION]: version,
      })
    );
}

/** Pass the OTLP settings on through the standard variables. */
export function configureExporter(
  endpoint?: string,
  headers?: Record<string, string> | string
): void {
  if (endpoint) process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
  if (!headers) return;
  process.env.OTEL_EXPORTER_OTLP_HEADERS =
    typeof headers === 'string'
      ? headers
      : Object.entries(headers)
          .map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
          .join(',');
}

/** What `init()` works with, and how to undo it. */
interface Setup<Provider> {
  provider: Provider;
  /** Only for a provider of ours: the app looks after its own. */
  owned?: Flushable;
  /** Make room for the next `init()`. */
  release(): void;
}

// Once in place these stay: there is nothing in them to renew.
let propagating = false;

/** Join the app's tracer provider, or make one. `extended` tells if our processor is in it. */
export function setupTracerProvider(
  resource: Resource,
  batch: boolean,
  processor: SpanProcessor
): Setup<TracerProvider> & { extended: boolean } {
  const current = existingTracerProvider();
  if (current) {
    const extended = addSpanProcessor(current, processor);
    return { provider: current, extended, release: () => removeSpanProcessor(current, processor) };
  }
  const provider = new SdkTracerProvider({
    resource,
    spanProcessors: [
      processor,
      ...exporters('traces', () => new ConsoleSpanExporter()).map(({ exporter, isConsole }) =>
        batch && !isConsole
          ? new BatchSpanProcessor({ exporter: exporter as SpanExporter })
          : new SimpleSpanProcessor({ exporter: exporter as SpanExporter })
      ),
    ],
  });
  if (!propagating) {
    propagating = true;
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(
      new CompositePropagator({
        propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
      })
    );
  }
  trace.setGlobalTracerProvider(provider);
  return { provider, extended: true, owned: provider, release: () => trace.disable() };
}

function existingTracerProvider(): TracerProvider | undefined {
  const global = trace.getTracerProvider();
  const current = (global as ProxyTracerProvider).getDelegate?.() ?? global;
  return 'forceFlush' in current ? current : undefined;
}

/** Return the meter provider the app set up, or make one. */
export function setupMeterProvider(resource: Resource): Setup<MeterProvider> {
  const current = metrics.getMeterProvider();
  if ('forceFlush' in current) return { provider: current, release() {} };
  const provider = new SdkMeterProvider({
    resource,
    readers: exporters('metrics', () => new ConsoleMetricExporter()).map(
      ({ exporter }) =>
        new PeriodicExportingMetricReader({
          exporter: exporter as PushMetricExporter,
          exportIntervalMillis: Number(process.env.OTEL_METRIC_EXPORT_INTERVAL) || 60_000,
          exportTimeoutMillis: Number(process.env.OTEL_METRIC_EXPORT_TIMEOUT) || 30_000,
        })
    ),
  });
  metrics.setGlobalMeterProvider(provider);
  return { provider, owned: provider, release: () => metrics.disable() };
}

type Exporter = SpanExporter | PushMetricExporter;

const OTLP = {
  traces: ['exporter-trace-otlp', 'OTLPTraceExporter'],
  metrics: ['exporter-metrics-otlp', 'OTLPMetricExporter'],
} as const;

const TRANSPORTS: Record<string, string> = {
  grpc: 'grpc',
  'http/json': 'http',
  'http/protobuf': 'proto',
};

function exporters(
  signal: keyof typeof OTLP,
  console: () => Exporter
): { exporter: Exporter; isConsole: boolean }[] {
  const upper = signal.toUpperCase();
  const names = (process.env[`OTEL_${upper}_EXPORTER`] ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  if (!names.length) {
    const endpoint =
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??
      process.env[`OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`];
    names.push(endpoint ? 'otlp' : 'console');
  }
  return names.flatMap((name): { exporter: Exporter; isConsole: boolean }[] => {
    if (name === 'console') return [{ exporter: console(), isConsole: true }];
    const exporter = name === 'otlp' ? otlpExporter(signal) : undefined;
    if (exporter) return [{ exporter, isConsole: false }];
    if (name !== 'otlp' && name !== 'none') {
      diag.warn(`openlit: ignoring unknown exporter "${name}" in OTEL_${upper}_EXPORTER`);
    }
    return [];
  });
}

function otlpExporter(signal: keyof typeof OTLP): Exporter | undefined {
  const protocol =
    process.env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_PROTOCOL`] ??
    process.env.OTEL_EXPORTER_OTLP_PROTOCOL ??
    'http/protobuf';
  const [prefix, name] = OTLP[signal];
  const library = `@opentelemetry/${prefix}-${TRANSPORTS[protocol] ?? 'proto'}`;
  try {
    // Loaded here, as an app only ever uses one of them.
    return new (require(library)[name])();
  } catch (error) {
    diag.error(`openlit: could not load the exporter. Is ${library} installed?`, error);
    return undefined;
  }
}

/** Give instrumentations meters that add the same attributes to everything. */
export function withAttributes(provider: MeterProvider, extra: Attributes): MeterProvider {
  const wrapMeter = (meter: Meter): Meter =>
    new Proxy(meter, {
      get(target, name, receiver) {
        const value = Reflect.get(target, name, receiver);
        if (typeof value !== 'function') return value;
        // Observable instruments report through callbacks, which only our own have.
        if (!/^create(?!Observable)/.test(String(name))) return value.bind(target);
        return (...args: unknown[]) => wrapInstrument(value.apply(target, args));
      },
    });
  const wrapInstrument = (instrument: any) => {
    const method = 'record' in instrument ? 'record' : 'add';
    return {
      [method]: (amount: number, attributes?: Attributes, ...rest: unknown[]) =>
        instrument[method](amount, { ...extra, ...attributes }, ...rest),
    };
  };
  return { getMeter: (...args) => wrapMeter(provider.getMeter(...args)) };
}
