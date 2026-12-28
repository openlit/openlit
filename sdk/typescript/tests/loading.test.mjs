/** Loads OpenLIT every way apps do, against OpenAI's real client and a local server. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { exportedMetrics, exportedSpans, exportTo, run, startServer } from './helpers.mjs';

const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
const base = { id: 'c1', model: 'gpt-4o-2024-08-06', created: 1, service_tier: 'default' };

function respond(path, body) {
  if (path.includes('/chat/completions')) {
    if (body.model === 'missing')
      return { status: 404, body: { error: { message: 'no such model' } } };
    if (body.stream) {
      const choice = (delta, finish_reason = null) => ({ index: 0, delta, finish_reason });
      return [
        {
          ...base,
          object: 'chat.completion.chunk',
          choices: [choice({ role: 'assistant', content: 'Sunny' })],
        },
        { ...base, object: 'chat.completion.chunk', choices: [choice({ content: ' day' })] },
        { ...base, object: 'chat.completion.chunk', choices: [choice({}, 'stop')], usage },
      ];
    }
    const message = { role: 'assistant', content: 'Sunny' };
    return {
      ...base,
      object: 'chat.completion',
      usage,
      choices: [{ index: 0, message, finish_reason: 'stop' }],
    };
  }
  if (path.includes('/embeddings')) {
    return {
      model: body.model,
      object: 'list',
      usage: { prompt_tokens: 5, total_tokens: 5 },
      data: [{ index: 0, embedding: [0.1] }],
    };
  }
  if (path.includes('/responses')) {
    const response = {
      id: 'r1',
      object: 'response',
      model: base.model,
      status: 'completed',
      output: [
        {
          type: 'message',
          id: 'm',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'Sunny', annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
      },
    };
    return body.stream ? [{ type: 'response.completed', response }] : response;
  }
  return {};
}

const register = pathToFileURL(fileURLToPath(new URL('../dist/register.js', import.meta.url))).href;
const WAYS = {
  'require, then init()': { fixture: 'openai.cjs' },
  'import() after init()': { fixture: 'openai-import.mjs', env: { CALL_INIT: '1' } },
  '--import openlit/register with an ES module': {
    fixture: 'openai-static.mjs',
    nodeArgs: ['--import', register],
  },
  '--import openlit/register with CommonJS': {
    fixture: 'openai.cjs',
    nodeArgs: ['--import', register],
  },
};

describe('loading', { concurrency: true }, () => {
  for (const [way, { fixture, env, nodeArgs }] of Object.entries(WAYS)) {
    describe(way, () => {
      let server, spans, metrics, result;
      before(async () => {
        server = await startServer(respond);
        result = await run(fixture, {
          nodeArgs,
          env: {
            ...exportTo(server),
            ...env,
            API: server.url,
            OTEL_SERVICE_NAME: 'shop',
            OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment.name=test',
            OTEL_NODE_DISABLED_INSTRUMENTATIONS: 'http,undici',
          },
        });
        spans = exportedSpans(server.requests);
        metrics = exportedMetrics(server.requests);
      });
      after(() => server.close());

      it('runs without a word', () => {
        assert.equal(result.code, 0, result.errors);
        assert.doesNotMatch(result.errors, /openlit:/);
      });

      it('records each call once', () => {
        assert.deepEqual(
          spans.map(({ name }) => name),
          [
            'chat gpt-4o',
            'chat gpt-4o',
            'embeddings text-embedding-3-small',
            'chat gpt-4o',
            'chat gpt-4o',
            'chat missing',
          ]
        );
      });

      it('records what was said, what it cost and which agent version it was', () => {
        for (const { attributes } of spans.slice(0, 2)) {
          assert.equal(attributes['gen_ai.provider.name'], 'openai');
          assert.equal(attributes['gen_ai.usage.input_tokens'], 1000);
          assert.equal(attributes['gen_ai.usage.cost'], 0.0035);
          assert.equal(attributes['gen_ai.usage.cost.currency'], 'USD');
          assert.match(attributes['openlit.agent.version_hash'], /^[0-9a-f]{16}$/);
          assert.match(attributes['gen_ai.output.messages'], /Sunny/);
        }
        const [first] = spans;
        assert.equal(JSON.parse(first.attributes['gen_ai.tool.definitions'])[0].name, 'weather');
        assert.equal(first.attributes['gen_ai.request.service_tier'], 'auto');
        assert.equal(first.attributes['gen_ai.response.service_tier'], 'default');
      });

      it('records errors', () => {
        const failed = spans.at(-1);
        assert.equal(failed.status.code, 2);
        assert.ok(failed.attributes['error.type']);
      });

      it('describes the service', () => {
        const { resource } = spans[0];
        assert.equal(resource['service.name'], 'shop');
        assert.equal(resource['deployment.environment.name'], 'test');
        assert.equal(resource['telemetry.distro.name'], 'openlit');
      });

      it('records metrics', () => {
        assert.ok(metrics['gen_ai.client.inference.duration']);
        assert.ok(metrics['gen_ai.client.inference.operation.input_tokens']);
        assert.ok(metrics['gen_ai.client.inference.time_to_first_chunk']);
        const total = metrics['gen_ai.usage.cost'].reduce((sum, point) => sum + point.count, 0);
        assert.equal(total, 5);
      });
    });
  }
});
