/** What OpenLIT adds to every span, in an app with OpenTelemetry providers of its own. */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { internal, requireFromPackage } from './helpers.mjs';

const { context, metrics, trace, SpanKind } = requireFromPackage('@opentelemetry/api');
const { AsyncLocalStorageContextManager } = requireFromPackage(
  '@opentelemetry/context-async-hooks'
);
const { TelemetryHandler } = requireFromPackage('@opentelemetry/genai-util');
const { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } = requireFromPackage(
  '@opentelemetry/sdk-trace'
);
const { InMemoryMetricExporter, MeterProvider, PeriodicExportingMetricReader } = requireFromPackage(
  '@opentelemetry/sdk-metrics'
);
const openlit = internal('index');

// The app sets its own up first, and OpenLIT has to join them.
const exporter = new InMemorySpanExporter();
const metricExporter = new InMemoryMetricExporter(0);
const reader = new PeriodicExportingMetricReader({ exporter: metricExporter });
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
trace.setGlobalTracerProvider(
  new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
);
metrics.setGlobalMeterProvider(new MeterProvider({ readers: [reader] }));

openlit.init({
  customAttributes: { team: 'search' },
  customMetricsAttributes: { region: 'eu' },
  redactContent: true,
  pricingJson: { chat: { m: { promptPrice: 1, completionPrice: 1 } } },
  disabledInstrumentors: ['http', 'undici'],
});

const handler = new TelemetryHandler({
  instrumentationName: 'test',
  instrumentationVersion: '1',
  tracerProvider: trace.getTracerProvider(),
  config: { captureContent: 'span_only' },
});
const finished = () => exporter.getFinishedSpans();
const byName = (name) => finished().find((span) => span.name === name);
const chat = (options = {}) =>
  handler.startInference({ providerName: 'p', requestModel: 'm', ...options });

beforeEach(() => exporter.reset());

describe('attributes', () => {
  it('follow async code, nest, and end with the block', async () => {
    await openlit.attributes({ a: 1, b: 1 }, async () => {
      await new Promise(setImmediate);
      openlit.attributes({ b: 2 }, () => chat().stop());
    });
    chat().stop();
    const [inside, outside] = finished().map((span) => span.attributes);
    assert.deepEqual([inside.a, inside.b, inside.team], [1, 2, 'search']);
    assert.deepEqual([outside.a, outside.team], [undefined, 'search']);
  });

  it('record sessions and agent versions under their standard names', () => {
    openlit.session('s-1', () => openlit.agentVersion('v2', () => chat().stop()));
    const { attributes } = finished()[0];
    assert.equal(attributes['gen_ai.conversation.id'], 's-1');
    assert.equal(attributes['gen_ai.agent.version'], 'v2');
  });
});

describe('the trace of an agent', () => {
  it('is one tree, with the agent on its tools and its session on everything', () => {
    const agent = handler.startLocalAgent({ agentName: 'planner', conversationId: 's-2' });
    agent.withContext(() => {
      chat().stop();
      const tool = handler.startTool({ toolName: 'search' });
      tool.withContext(() => handler.startLocalAgent({ agentName: 'helper' }).stop());
      tool.stop();
    });
    agent.stop();
    const [model, helper, tool, planner] = finished();
    assert.equal(model.parentSpanContext.spanId, planner.spanContext().spanId);
    assert.equal(helper.parentSpanContext.spanId, tool.spanContext().spanId);
    assert.equal(tool.attributes['gen_ai.agent.name'], 'planner');
    assert.equal(model.attributes['gen_ai.conversation.id'], 's-2');
    assert.equal(planner.attributes['gen_ai.agent.invocation.root'], true);
    assert.equal(helper.attributes['gen_ai.agent.invocation.root'], undefined);
    assert.equal(planner.attributes['gen_ai.usage.cost'], undefined);
  });

  it('has a model call once, when a framework and its client both record it', () => {
    const outer = chat();
    outer.withContext(() => {
      const inner = chat();
      inner.withContext(() => trace.getTracer('app').startSpan('GET').end());
      inner.setUsage({ inputTokenCount: 5 });
      inner.stop();
    });
    outer.stop();
    assert.deepEqual(
      finished().map(({ name }) => name),
      ['GET', 'chat m']
    );
    assert.equal(byName('GET').parentSpanContext.spanId, byName('chat m').spanContext().spanId);
  });

  it('keeps model calls a tool makes', () => {
    const outer = chat();
    const tool = outer.withContext(() => handler.startTool({ toolName: 't' }));
    tool.withContext(() => chat().stop());
    tool.stop();
    outer.stop();
    assert.equal(finished().length, 3);
  });
});

it('redacts what it records', () => {
  const content = 'mail jane.doe@example.com';
  chat({ inputMessages: [{ role: 'user', parts: [{ type: 'text', content }] }] }).stop();
  assert.match(finished()[0].attributes['gen_ai.input.messages'], /mail \[REDACTED:email\]/);
});

describe('openlit.trace', () => {
  it('records arguments, results and errors, and changes neither', async () => {
    const double = openlit.trace(async function double(n) {
      if (n < 0) throw new RangeError('no');
      return { n: n * 2 };
    });
    assert.deepEqual(await double(2), { n: 4 });
    await assert.rejects(double(-1), RangeError);
    const [good, bad] = finished();
    assert.equal(good.name, 'double');
    assert.equal(good.kind, SpanKind.INTERNAL);
    assert.equal(good.attributes['openlit.function.args'], '[2]');
    assert.equal(good.attributes['openlit.function.result'], '{"n":4}');
    assert.equal(bad.attributes['error.type'], 'RangeError');
    assert.equal(bad.status.code, 2);
  });

  it('never breaks the app over what cannot be written down', () => {
    const fail = () => {
      throw new Error('no');
    };
    const circular = Object.create(null);
    circular.self = circular;
    const same = openlit.trace((value) => value, 'same');
    for (const value of [{ toJSON: fail, toString: fail }, circular]) {
      assert.equal(same(value), value);
      assert.equal(finished()[0].attributes['openlit.function.result'], undefined);
      exporter.reset();
    }
  });

  it('covers all that a generator does', async () => {
    function* count() {
      chat().stop();
      yield 1;
      yield 2;
    }
    async function* later() {
      yield* count();
      throw new RangeError('no');
    }
    assert.deepEqual([...openlit.trace(count)()], [1, 2]);
    const [model, whole] = finished();
    assert.equal(model.parentSpanContext.spanId, whole.spanContext().spanId);
    exporter.reset();

    const seen = [];
    await assert.rejects(async () => {
      for await (const value of openlit.trace(later)()) seen.push(value);
    }, RangeError);
    assert.deepEqual(seen, [1, 2]);
    const [inner, failed] = finished();
    assert.equal(inner.parentSpanContext.spanId, failed.spanContext().spanId);
    assert.equal(failed.attributes['error.type'], 'RangeError');
    exporter.reset();

    for (const _ of openlit.trace(count)()) break;
    assert.deepEqual(
      finished().map(({ name, status }) => [name, status.code]),
      [
        ['chat m', 0],
        ['count', 0],
      ]
    );
  });

  it('puts spans under a block, even when it is synchronous', () => {
    const result = openlit.startTrace('block', (span) => {
      span.setResult('done');
      span.setMetadata({ step: 1 });
      chat().stop();
      return 7;
    });
    assert.equal(result, 7);
    const [model, block] = finished();
    assert.equal(model.parentSpanContext.spanId, block.spanContext().spanId);
    assert.equal(block.attributes.step, 1);
  });
});

/** The data points so far of a metric, by the names of agents or tools. */
async function points(name, label) {
  await reader.forceFlush();
  const found = metricExporter
    .getMetrics()
    .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap((scope) => scope.metrics))
    .filter(({ descriptor }) => descriptor.name === name)
    .flatMap(({ dataPoints }) => dataPoints);
  return Object.fromEntries(found.map((point) => [point.attributes[label], point]));
}

it('records how long agents and tools took, and what each agent called', async () => {
  const agent = handler.startLocalAgent({ agentName: 'metered' });
  agent.withContext(() => {
    chat().stop();
    chat().stop();
    const tool = handler.startTool({ toolName: 'metered tool' });
    tool.withContext(() => {
      const nested = handler.startLocalAgent({ agentName: 'nested' });
      nested.withContext(() => chat().stop());
      nested.stop();
    });
    tool.stop();
  });
  agent.stop();
  // The same from an instrumentation that only makes spans.
  const attributes = { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'plain' };
  trace.getTracer('other').startActiveSpan('invoke_agent plain', { attributes }, (span) => {
    chat().stop();
    span.end();
  });

  const count = async (name) =>
    Object.fromEntries(
      Object.entries(await points(name, 'gen_ai.agent.name'))
        .filter(([agentName]) => ['metered', 'nested', 'plain'].includes(agentName))
        .map(([agentName, { value }]) => [agentName, [value.count, value.sum]])
    );
  assert.deepEqual(await count('gen_ai.invoke_agent.inference_calls'), {
    metered: [1, 2],
    nested: [1, 1],
    plain: [1, 1],
  });
  assert.deepEqual(await count('gen_ai.invoke_agent.tool_calls'), {
    metered: [1, 1],
    nested: [1, 0],
    plain: [1, 0],
  });
  const agents = await points('gen_ai.invoke_agent.duration', 'gen_ai.agent.name');
  for (const name of ['metered', 'nested', 'plain']) assert.equal(agents[name].value.count, 1);
  const tools = await points('gen_ai.execute_tool.duration', 'gen_ai.tool.name');
  assert.equal(tools['metered tool'].value.count, 1);
  assert.equal(tools['metered tool'].attributes['gen_ai.agent.name'], 'metered');
});

it('leaves alone what an instrumentation counts itself', async () => {
  const agent = handler.startLocalAgent({ agentName: 'counted' });
  agent.withContext(() => {
    chat().stop();
    const labels = { 'gen_ai.agent.name': 'counted' };
    handler.recordInvokeAgentInferenceCalls(3, labels, context.active());
  });
  agent.stop();
  const { counted } = await points('gen_ai.invoke_agent.inference_calls', 'gen_ai.agent.name');
  assert.deepEqual([counted.value.count, counted.value.sum], [1, 3]);
});

it('records cost as a metric, with the attributes the app chose', async () => {
  const call = chat({ requestModel: 'm', operationName: 'text_completion' });
  call.setUsage({ inputTokenCount: 1000, outputTokenCount: 0 });
  call.stop();
  await reader.forceFlush();
  const all = metricExporter
    .getMetrics()
    .flatMap(({ scopeMetrics }) => scopeMetrics.flatMap((scope) => scope.metrics));
  const cost = all.find(({ descriptor }) => descriptor.name === 'gen_ai.usage.cost');
  const [point] = cost.dataPoints;
  assert.equal(point.value.sum, 1);
  assert.equal(point.attributes.region, 'eu');
  assert.equal(point.attributes['gen_ai.request.model'], 'm');
});
