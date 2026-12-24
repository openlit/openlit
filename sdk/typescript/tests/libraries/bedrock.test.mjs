import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertAttributes,
  assertFailed,
  metricNames,
  metricPoints,
  mockApi,
  onlySpan,
  readAll,
  require,
} from '../harness.mjs';

const {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  InvokeModelCommand,
} = require('@aws-sdk/client-bedrock-runtime');
const { NodeHttpHandler } = require('@smithy/node-http-handler');
const { EventStreamCodec } = require('@smithy/core/event-streams');
const api = await mockApi();
const client = new BedrockRuntimeClient({
  region: 'us-east-1',
  requestHandler: new NodeHttpHandler(),
  endpoint: api.url,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
});
const modelId = 'anthropic.claude-3-haiku-20240307-v1:0';

it('records Converse with what was said', async () => {
  api.answers = () => ({
    output: { message: { role: 'assistant', content: [{ text: 'It is sunny' }] } },
    stopReason: 'end_turn',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
  await client.send(
    new ConverseCommand({
      modelId,
      system: [{ text: 'Be brief' }],
      messages: [{ role: 'user', content: [{ text: 'Weather?' }] }],
    })
  );
  const span = onlySpan();
  assertAttributes(span, {
    'gen_ai.operation.name': 'chat',
    'gen_ai.provider.name': 'aws.bedrock',
    'gen_ai.system': undefined,
    'gen_ai.usage.input_tokens': 10,
    'gen_ai.system_instructions': [{ type: 'text', content: 'Be brief' }],
    'gen_ai.input.messages': [{ role: 'user', parts: [{ type: 'text', content: 'Weather?' }] }],
  });
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
  assert.ok(span.attributes['gen_ai.usage.cost'] > 0);
});

it('records InvokeModel as a chat', async () => {
  api.answers = () => ({
    content: [{ type: 'text', text: 'It is sunny' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  const body = JSON.stringify({
    max_tokens: 10,
    system: 'Be brief',
    messages: [{ role: 'user', content: 'Weather?' }],
  });
  await client.send(new InvokeModelCommand({ modelId, body, contentType: 'application/json' }));
  const span = onlySpan();
  assert.equal(span.attributes['gen_ai.operation.name'], 'chat');
  assert.equal(span.attributes['gen_ai.output.messages'][0].parts[0].content, 'It is sunny');
});

/** Events as AWS streams them. */
function eventStream(events) {
  const codec = new EventStreamCodec(
    (bytes) => Buffer.from(bytes).toString(),
    (string) => Buffer.from(string)
  );
  return Buffer.concat(
    events.map(([type, body, kind = 'event']) =>
      codec.encode({
        headers: {
          ':message-type': { type: 'string', value: kind },
          [`:${kind}-type`]: { type: 'string', value: type },
          ':content-type': { type: 'string', value: 'application/json' },
        },
        body: Buffer.from(JSON.stringify(body)),
      })
    )
  );
}

describe('a stream', () => {
  const events = [
    ['messageStart', { role: 'assistant' }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'It is ' } }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'sunny' } }],
  ];
  const end = [
    ['messageStop', { stopReason: 'end_turn' }],
    ['metadata', { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }],
  ];
  const send = async (sent) => {
    api.answers = () => eventStream(sent);
    const messages = [{ role: 'user', content: [{ text: 'Weather?' }] }];
    return (await client.send(new ConverseStreamCommand({ modelId, messages }))).stream;
  };
  const said = (span) => span.attributes['gen_ai.output.messages'][0].parts[0].content;

  it('is recorded when it ends, with the time of its chunks', async () => {
    await readAll(await send([...events, ...end]));
    const span = onlySpan();
    assert.equal(said(span), 'It is sunny');
    assertAttributes(span, {
      'gen_ai.response.finish_reasons': ['stop'],
      'gen_ai.usage.output_tokens': 5,
    });
    const [first] = await metricPoints('gen_ai.client.inference.time_to_first_chunk');
    const [later] = await metricPoints('gen_ai.client.inference.time_per_output_chunk');
    assert.deepEqual([first.value.count, later.value.count], [1, 1]);
  });

  it('keeps what it had sent when it fails', async () => {
    const error = ['throttlingException', { message: 'slow down' }, 'exception'];
    await assert.rejects(readAll(await send([...events, error])));
    assertFailed(onlySpan(), 'ThrottlingException', /slow down/);
    assert.equal(said(onlySpan()), 'It is sunny');
    assert.deepEqual(onlySpan().attributes['gen_ai.response.finish_reasons'], ['error']);
  });

  it('tells when the app stopped reading', async () => {
    for await (const event of await send([...events, ...end])) if (event.contentBlockDelta) break;
    assert.equal(said(onlySpan()), 'It is ');
    assert.deepEqual(onlySpan().attributes['gen_ai.response.finish_reasons'], ['interrupted']);
    assert.equal(onlySpan().status.code, 0);
  });
});

it('records metrics under current names only', async () => {
  const names = await metricNames();
  assert.ok(names.has('gen_ai.client.inference.duration'));
  assert.ok(!names.has('gen_ai.client.token.usage'));
});
