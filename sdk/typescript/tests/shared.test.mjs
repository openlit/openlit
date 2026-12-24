/** The cases every OpenLIT SDK has to agree on. They live in `sdk/shared`. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { internal, requireFromPackage, shared } from './helpers.mjs';

const { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } = requireFromPackage(
  '@opentelemetry/sdk-trace'
);
const { OpenLITSpanProcessor } = internal('processor');
const { Pricing } = internal('pricing');
const { Redactor } = internal('redact');
const { agentVersionHash } = internal('version-hash');
const { chatPatch, embeddingsPatch, inputMessages, remoteAgentPatch } = internal('chat');
const { defineIntegration } = internal('integration');
const { imagePatch, speechPatch, transcriptPatch } = internal('media');
const semconv = internal('semconv');

const costs = shared('cases/cost.json');

/** What the processor makes of a span with these attributes. */
function finish(attributes, options = {}) {
  const exporter = new InMemorySpanExporter();
  const pricing = new Pricing();
  pricing.set(costs.prices);
  const provider = new TracerProvider({
    spanProcessors: [
      new OpenLITSpanProcessor({ pricing, ...options }),
      new SimpleSpanProcessor({ exporter }),
    ],
  });
  provider.getTracer('test').startSpan('s', { attributes }).end();
  return exporter.getFinishedSpans()[0].attributes;
}

const parse = (value) =>
  typeof value === 'string' && /^[[{]/.test(value) ? JSON.parse(value) : value;
const plain = (value) =>
  JSON.parse(
    JSON.stringify(value, (_, item) =>
      item?.type === 'Buffer' ? Buffer.from(item.data).toString('base64') : item
    )
  );

describe('shared names', () => {
  for (const [constant, name] of Object.entries(shared('names.json').attributes)) {
    it(name, () => assert.equal(semconv[constant], name));
  }
});

for (const name of ['redaction.json', 'tokens.json']) {
  it(`packages the current ${name}`, () => {
    const packaged = readFileSync(new URL(`../dist/data/${name}`, import.meta.url));
    assert.deepEqual(JSON.parse(packaged), shared(name));
  });
}

describe('token estimates', () => {
  const cases = shared('cases/tokens.json');
  const json = (value) => value && JSON.stringify(value);
  const call = ({ model, instructions, input, output, tools, known = {} }) => ({
    [semconv.ATTR_GEN_AI_OPERATION_NAME]: 'chat',
    [semconv.ATTR_GEN_AI_REQUEST_MODEL]: model,
    [semconv.ATTR_GEN_AI_SYSTEM_INSTRUCTIONS]: json(instructions),
    [semconv.ATTR_GEN_AI_INPUT_MESSAGES]: json(input),
    [semconv.ATTR_GEN_AI_OUTPUT_MESSAGES]: json(output),
    [semconv.ATTR_GEN_AI_TOOL_DEFINITIONS]: json(tools),
    [semconv.ATTR_GEN_AI_USAGE_INPUT_TOKENS]: known.input,
  });
  const usage = (attributes) => [
    attributes[semconv.ATTR_GEN_AI_USAGE_INPUT_TOKENS],
    attributes[semconv.ATTR_GEN_AI_USAGE_OUTPUT_TOKENS],
    attributes[semconv.OPENLIT_USAGE_ESTIMATED],
  ];

  for (const test of cases) {
    it(test.name, () => {
      const { input, output } = test.expected ?? test.known ?? {};
      const expected = [input, output, test.expected ? true : undefined];
      assert.deepEqual(usage(finish(call(test))), expected);
    });
  }

  it('need no content on the span', () => {
    const attributes = finish(call(cases[0]), { captureContent: false });
    assert.equal(attributes[semconv.ATTR_GEN_AI_INPUT_MESSAGES], undefined);
    assert.equal(attributes[semconv.OPENLIT_USAGE_ESTIMATED], true);
  });

  for (const billed of [
    { [semconv.GEN_AI_RESPONSE_CACHED]: true },
    { [semconv.GEN_AI_USAGE_COST]: 0.5 },
  ]) {
    it(`are not made with ${Object.keys(billed)[0]}`, () => {
      const attributes = finish({ ...call(cases[0]), ...billed });
      assert.equal(attributes[semconv.OPENLIT_USAGE_ESTIMATED], undefined);
    });
  }

  it('can be turned off', () => {
    const attributes = finish(call(cases[0]), { estimateTokens: false });
    assert.deepEqual(usage(attributes), [undefined, undefined, undefined]);
  });
});

describe('cost', () => {
  for (const test of costs.cases) {
    it(test.name, () => {
      const attributes = finish({
        [semconv.ATTR_GEN_AI_OPERATION_NAME]: test.operation,
        [semconv.ATTR_GEN_AI_REQUEST_MODEL]: test.model,
        [semconv.ATTR_GEN_AI_USAGE_INPUT_TOKENS]: test.input,
        [semconv.ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]: test.output,
        [semconv.ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: test.cacheRead,
        [semconv.GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS]: test.cacheWrite,
        'openlit.internal.cache_write_1h': test.cacheWrite1h,
      });
      assert.equal(attributes['openlit.internal.cache_write_1h'], undefined);
      const cost = attributes[semconv.GEN_AI_USAGE_COST];
      if (test.expected === null) assert.equal(cost, undefined);
      else assert.ok(Math.abs(cost - test.expected) < 1e-9, `${cost} is not ${test.expected}`);
    });
  }
});

describe('version hash', () => {
  for (const { name, input, expected } of shared('cases/version_hash.json')) {
    it(name, () => assert.equal(agentVersionHash(input), expected));
  }
});

describe('streams', () => {
  const { MessageReader } = internal('anthropic');
  const { ChatStream } = internal('chat');
  const { GenerateReader } = internal('google');
  const delta = (value) => ({ choices: [{ index: 0, delta: value }] });
  const candidate = (...parts) => ({ candidates: [{ index: 0, content: { parts } }] });
  const chunks = {
    chat: [
      () => new ChatStream(),
      [{ content: 'a' }, { refusal: 'no' }, { reasoning_content: 'hm' }].map(delta),
      [{ role: 'assistant', content: '' }, {}].map(delta).concat({ choices: [], usage: {} }),
    ],
    'chat with tools': [
      () => new ChatStream(),
      [{ name: 'f', arguments: '' }, { arguments: '{' }].map((call) =>
        delta({ tool_calls: [{ index: 0, function: call }] })
      ),
      [delta({ tool_calls: [{ index: 0, function: { arguments: '' } }] })],
    ],
    messages: [
      () => new MessageReader(),
      [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'f' } },
        { type: 'content_block_delta', index: 0, delta: { partial_json: '{' } },
      ],
      [
        { type: 'message_start', message: {} },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ],
    ],
    gemini: [
      () => new GenerateReader(),
      [candidate({ text: 'a' }), candidate({ functionCall: { name: 'f' } })],
      [candidate({ text: '' }), { candidates: [{ index: 0, finishReason: 'STOP' }] }, {}],
    ],
  };
  for (const [name, [reader, withOutput, without]] of Object.entries(chunks)) {
    it(`counts only chunks of ${name} with something new`, () => {
      const stream = reader();
      for (const chunk of withOutput) assert.equal(stream.add(chunk), true, JSON.stringify(chunk));
      for (const chunk of without) assert.equal(stream.add(chunk), false, JSON.stringify(chunk));
    });
  }
});

describe('truncation', () => {
  for (const { name, limit, input, expected } of shared('cases/truncate.json')) {
    it(name, () => {
      const key = semconv.ATTR_GEN_AI_INPUT_MESSAGES;
      const value = typeof input === 'string' ? input : JSON.stringify(input);
      assert.deepEqual(parse(finish({ [key]: value }, { maxContentLength: limit })[key]), expected);
    });
  }
});

describe('tool results', () => {
  for (const { name, input, expected } of shared('cases/tool_result.json')) {
    it(name, () => {
      const key = semconv.ATTR_GEN_AI_TOOL_CALL_RESULT;
      const attributes = finish({
        [semconv.ATTR_GEN_AI_OPERATION_NAME]: 'execute_tool',
        [key]: typeof input === 'string' ? input : JSON.stringify(input),
      });
      assert.deepEqual(parse(attributes[key]), expected);
    });
  }
});

describe('messages', () => {
  for (const { name, input, expected } of shared('cases/messages.json')) {
    it(name, () => assert.deepEqual(plain(inputMessages(input)), expected));
  }
});

describe('redaction', () => {
  const redactor = new Redactor();
  for (const { name, input, expected } of shared('cases/redaction.json')) {
    it(name, () => {
      const value = input?.join ? input.join.join('') : (input?.value ?? input);
      assert.deepEqual(redactor.value(value), expected);
    });
  }

  it('covers the keys of an object', () => {
    assert.deepEqual(redactor.value({ 'jane@example.com': 1 }), { '[REDACTED:email]': 1 });
  });

  it('covers events, the status and custom patterns, and leaves identifiers', () => {
    const attributes = finish(
      { note: 'badge B-123', 'user.id': 'jane@example.com' },
      { redactor: new Redactor({ badge: 'B-\\d+' }) }
    );
    assert.deepEqual(
      { ...attributes },
      { note: 'badge [REDACTED:badge]', 'user.id': 'jane@example.com' }
    );
  });
});

const FIRST_CHUNK = 'gen_ai.response.time_to_first_chunk';
const calls = shared('cases/calls.json');
const on = 'Client.prototype';
const patches = {
  chat: chatPatch(on, 'create', 'acme'),
  text_completion: chatPatch(on, 'create', 'acme', { operation: 'text_completion' }),
  remote_agent: remoteAgentPatch(on, 'create', 'acme', (params) => params.agent_id),
  embeddings: embeddingsPatch(on, 'create', 'acme'),
  speech: speechPatch(on, 'create', 'acme'),
  transcript: transcriptPatch(on, 'create', 'acme'),
  image: imagePatch(on, 'create', 'acme'),
};

describe('calls', () => {
  const pricing = internal('pricing').pricing;
  for (const { name, kind, request, response, chunks, expected } of calls.cases) {
    it(name, async () => {
      class Client {
        baseURL = 'https://api.acme.test/v1';
        async create() {
          return chunks
            ? (async function* () {
                yield* chunks;
              })()
            : response;
        }
      }
      const exporter = new InMemorySpanExporter();
      pricing.set(calls.prices);
      const tracerProvider = new TracerProvider({
        spanProcessors: [
          new OpenLITSpanProcessor({ pricing }),
          new SimpleSpanProcessor({ exporter }),
        ],
      });
      const Acme = defineIntegration('acme', [{ name: 'acme', patches: [patches[kind]] }]);
      const acme = new Acme({ captureContent: 'span_only' });
      acme.setTracerProvider(tracerProvider);
      acme.patchModule({ Client });
      const answer = await new Client().create(request);
      if (chunks) for await (const _ of answer);
      const [span] = exporter.getFinishedSpans();
      const attributes = Object.fromEntries(
        Object.entries(span.attributes).map(([key, value]) => [key, parse(value)])
      );
      const { [FIRST_CHUNK]: firstChunk, ...rest } = attributes;
      const timed = chunks !== undefined && kind !== 'remote_agent';
      assert.equal(firstChunk !== undefined, timed);
      assert.deepEqual({ name: span.name, attributes: rest }, expected);
    });
  }
});

it('records the libraries it should', () => {
  const { REGISTRY, canonicalName } = internal('registry');
  const { BUILT_IN } = internal('native');
  const { both, typescript_only: own } = shared('libraries.json');
  const web = ['express', 'fastify', 'hapi', 'http', 'koa', 'nestjs-core', 'pg', 'undici'];
  assert.deepEqual(
    [...new Set([...Object.keys(REGISTRY), ...BUILT_IN])].sort(),
    [...both.map(canonicalName), ...Object.keys(own), ...web].sort()
  );
});
