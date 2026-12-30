/** Starts OpenLIT for tests that call real libraries, and keeps what they record. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, beforeEach } from 'node:test';
import { internal, requireFromPackage, startServer } from './helpers.mjs';

const { context, metrics, trace } = requireFromPackage('@opentelemetry/api');
const { AsyncLocalStorageContextManager } = requireFromPackage(
  '@opentelemetry/context-async-hooks'
);
const { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } = requireFromPackage(
  '@opentelemetry/sdk-trace'
);
const { InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } = requireFromPackage(
  '@opentelemetry/sdk-metrics'
);

const exporter = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(0);
const reader = new PeriodicExportingMetricReader({ exporter: metricExporter });
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
/** Spans in the order they started, as several can start within one tick of the clock. */
const started = [];
const order = {
  onStart: (span) => void started.push(span.spanContext().spanId),
  onEnd() {},
  forceFlush: async () => {},
  shutdown: async () => {},
};
trace.setGlobalTracerProvider(
  new TracerProvider({ spanProcessors: [order, new SimpleSpanProcessor({ exporter })] })
);
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));

export const openlit = internal('index');
const pricing = new URL('../../../assets/pricing.json', import.meta.url);
openlit.init({
  disabledInstrumentors: ['http', 'undici'],
  pricingJson: JSON.parse(readFileSync(pricing, 'utf8')),
});
export const tracer = trace.getTracer('app');

/** Loads a library as a CommonJS app would. */
export const require = createRequire(import.meta.url);

beforeEach(() => exporter.reset());

const parse = (value) =>
  typeof value === 'string' && /^\s*[[{]/.test(value) ? JSON.parse(value) : value;

/** The spans so far, in the order they started, with JSON attributes parsed. */
export function spans() {
  return exporter
    .getFinishedSpans()
    .map((span) => ({
      name: span.name,
      kind: span.kind,
      scope: span.instrumentationScope.name,
      status: span.status,
      id: span.spanContext().spanId,
      parent: span.parentSpanContext?.spanId,
      events: span.events.map(({ name, attributes }) => ({ name, attributes })),
      attributes: Object.fromEntries(
        Object.entries(span.attributes).map(([key, value]) => [key, parse(value)])
      ),
    }))
    .sort((a, b) => started.indexOf(a.id) - started.indexOf(b.id));
}

/** The one span there should be. */
export function onlySpan() {
  const all = spans();
  assert.equal(all.length, 1, `expected one span, got: ${all.map(({ name }) => name).join(', ')}`);
  return all[0];
}

/** Check attributes, without having to list every one. */
export function assertAttributes(span, expected) {
  const actual = Object.fromEntries(
    Object.keys(expected).map((key) => [key, span.attributes[key]])
  );
  assert.deepEqual(actual, expected);
}

export async function metricNames() {
  await reader.forceFlush();
  return new Set(
    metricExporter
      .getMetrics()
      .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap((scope) => scope.metrics))
      .map(({ descriptor }) => descriptor.name)
  );
}

/** The data points of a metric so far that have these labels. */
export async function metricPoints(name, labels = {}) {
  await reader.forceFlush();
  return metricExporter
    .getMetrics()
    .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap((scope) => scope.metrics))
    .filter(({ descriptor }) => descriptor.name === name)
    .flatMap(({ dataPoints }) => dataPoints)
    .filter(({ attributes }) =>
      Object.entries(labels).every(([key, value]) => attributes[key] === value)
    );
}

/** Check that a span says what went wrong, in its status and as an event. */
export function assertFailed(span, type, message) {
  assert.equal(span.attributes['error.type'], type);
  assert.equal(span.status.code, 2);
  assert.match(span.status.message ?? '', message);
  const [event] = span.events.filter(({ name }) => name === 'exception');
  assert.match(event?.attributes['exception.message'] ?? '', message);
}

/** A server for the whole file, which `answers` can be set on for each test. */
export async function mockApi() {
  const api = await startServer((path, body) => api.answers(path, body));
  after(() => api.close());
  return api;
}

const usage = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };
const call = {
  id: 'call-1',
  type: 'function',
  function: { name: 'weather', arguments: '{"city":"Paris"}' },
};

/** Answers in the shape of OpenAI's chat API, which most providers share. */
export function openaiShape(model) {
  const base = { id: 'resp-1', created: 1, model };
  return (path, body) => {
    if (/embed/.test(path)) {
      return { ...base, object: 'list', data: [{ index: 0, embedding: [0.1, 0.2] }], usage };
    }
    if (body?.stream) {
      const chunk = (delta, finish_reason = null, rest = {}) => ({
        ...base,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason }],
        ...rest,
      });
      return [
        chunk({ role: 'assistant', content: 'It is ' }),
        chunk({ content: 'sunny' }),
        chunk({}, 'stop', { usage }),
      ];
    }
    const message = body?.tools
      ? { role: 'assistant', content: null, tool_calls: [call] }
      : { role: 'assistant', content: 'It is sunny' };
    const finish_reason = body?.tools ? 'tool_calls' : 'stop';
    return {
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message, finish_reason }],
      usage,
    };
  };
}

export const messages = [
  { role: 'system', content: 'Be brief' },
  { role: 'user', content: 'Weather in Paris?' },
];
export const tools = [
  {
    type: 'function',
    function: {
      name: 'weather',
      description: 'Look up the weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    },
  },
];

/** What every chat with the API above should have on its span. */
export function assertChat(
  span,
  { provider, model, operation = 'chat', finish = 'stop', streamed = false }
) {
  assert.equal(span.name, `${operation} ${model}`);
  assert.equal(span.kind, 2);
  assertAttributes(span, {
    'gen_ai.operation.name': operation,
    'gen_ai.provider.name': provider,
    'gen_ai.request.model': model,
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.response.finish_reasons': [finish],
  });
  assert.match(span.attributes['openlit.agent.version_hash'], /^[0-9a-f]{16}$/);
  const [answer] = span.attributes['gen_ai.output.messages'];
  if (finish === 'stop') assert.deepEqual(answer.parts, [{ type: 'text', content: 'It is sunny' }]);
  else assert.deepEqual(answer.parts[0].arguments, { city: 'Paris' });
  if (streamed) assert.equal(span.attributes['gen_ai.request.stream'], true);
}

/** Read a stream to its end, as an app would. */
export async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}
