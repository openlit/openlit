/**
 * Checks what OpenLIT relies on inside OpenTelemetry's packages.
 *
 * A failure after an update shows what moved. Fix it in `src/upstream.ts` or
 * `src/openai-compatible.ts`, the only places that use it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { internal, requireFromPackage } from './helpers.mjs';

const { TracerProvider } = requireFromPackage('@opentelemetry/sdk-trace');
const { TelemetryHandler } = requireFromPackage('@opentelemetry/genai-util');
const incubating = {
  ...requireFromPackage('@opentelemetry/semantic-conventions/incubating'),
  ...requireFromPackage('@opentelemetry/semantic-conventions'),
};

it('spells every copied name as the conventions do', () => {
  const copied = Object.entries(internal('semconv')).filter(([name]) =>
    /^(ATTR|METRIC)_/.test(name)
  );
  assert.ok(copied.length > 20);
  for (const [constant, name] of copied) assert.equal(incubating[constant], name, constant);
});

it('copies no name the conventions have replaced', () => {
  const entry = requireFromPackage.resolve('@opentelemetry/semantic-conventions');
  const types = readFileSync(join(dirname(entry), 'experimental_attributes.d.cts'), 'utf8');
  const replaced = Object.keys(internal('semconv')).filter((constant) => {
    const comment = types.split(`const ${constant}:`)[0].split('/**').at(-1);
    return types.includes(`const ${constant}:`) && comment.includes('@deprecated Replaced');
  });
  assert.deepEqual(replaced, []);
});

it('can add a processor to a provider the app made', () => {
  const { addSpanProcessor } = internal('upstream');
  const ended = [];
  const provider = new TracerProvider({});
  const processor = {
    onStart() {},
    onEnd: (span) => ended.push(span.name),
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  assert.equal(addSpanProcessor(provider, processor), true);
  provider.getTracer('t').startSpan('s').end();
  assert.deepEqual(ended, ['s']);
});

it('can take the processor away again', () => {
  const { addSpanProcessor, removeSpanProcessor } = internal('upstream');
  const ended = [];
  const provider = new TracerProvider({});
  const processor = {
    onStart() {},
    onEnd: (span) => ended.push(span.name),
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  addSpanProcessor(provider, processor);
  removeSpanProcessor(provider, processor);
  provider.getTracer('t').startSpan('s').end();
  assert.deepEqual(ended, []);
});

it('lets the span processor add attributes while a span is ending', () => {
  const seen = [];
  const provider = new TracerProvider({
    spanProcessors: [
      {
        onStart() {},
        onEnding: (span) => span.setAttribute('late', 1),
        onEnd: (span) => seen.push(span.attributes.late),
        forceFlush: async () => {},
        shutdown: async () => {},
      },
    ],
  });
  provider.getTracer('t').startSpan('s').end();
  assert.deepEqual(seen, [1]);
});

describe('the GenAI handler', () => {
  for (const name of [
    'startInference',
    'startEmbedding',
    'startTool',
    'startLocalAgent',
    'startRemoteAgent',
    'wrapAsyncStream',
  ]) {
    it(name, () => assert.equal(typeof TelemetryHandler.prototype[name], 'function'));
  }
  it('records what agents and tools do', () => {
    const { AGENT_METRICS } = internal('upstream');
    assert.ok(AGENT_METRICS.length);
    for (const name of AGENT_METRICS) {
      assert.equal(typeof TelemetryHandler.prototype[name], 'function', name);
    }
  });
  it('records metrics through methods of its own', () => {
    const names = Object.getOwnPropertyNames(TelemetryHandler.prototype);
    assert.ok(names.some((name) => name.startsWith('record')));
  });
});

describe('the OpenAI instrumentation', () => {
  const { OpenAIInstrumentation } = requireFromPackage('@opentelemetry/instrumentation-openai');
  for (const name of internal('openai-compatible').INTERNALS) {
    it(name, () => assert.equal(typeof OpenAIInstrumentation.prototype[name], 'function'));
  }
});

it('the OpenAI Agents instrumentation keeps its spans where OpenLIT looks', async () => {
  const { OpenAIAgentsInstrumentation } = requireFromPackage(
    '@opentelemetry/instrumentation-openai-agents'
  );
  const processor = new OpenAIAgentsInstrumentation({ enabled: false })._getProcessor();
  assert.ok(processor._spanRecordsById instanceof Map);
  assert.ok(processor._traceRecordsById instanceof Map);
  assert.equal(typeof processor._getTracer().startSpan, 'function');
  assert.equal(typeof processor.onTraceStart, 'function');
});
