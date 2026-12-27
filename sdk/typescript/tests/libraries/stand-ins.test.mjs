/**
 * Libraries that need a browser, a paid process or a model on disk. What they do is
 * played by objects of the same shape.
 */
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { assertAttributes, onlySpan, spans } from '../harness.mjs';
import { internal } from '../helpers.mjs';

function patch(name, exports) {
  const Instrumentation = internal(`instrumentation/${name}`).default;
  new Instrumentation({ captureContent: 'span_only' }).patchModule(exports);
  return exports;
}

it('records a Cursor agent, whether or not its stream is read', async () => {
  class LocalAgent {
    agentId = 'agent-1';
    async send(_, { onDelta }) {
      const toolCall = { type: 'shell', args: { command: 'ls' } };
      await onDelta({ update: { type: 'tool-call-started', callId: 'c-1', toolCall } });
      const result = { status: 'success', value: { stdout: 'a.txt' } };
      const update = {
        type: 'tool-call-completed',
        callId: 'c-1',
        toolCall: { ...toolCall, result },
      };
      await onDelta({ update });
      const usage = { inputTokens: 12, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 0 };
      return { wait: async () => ({ status: 'finished', result: 'One file', usage }) };
    }
  }
  const { Agent } = patch('cursor-sdk', { Agent: { create: async () => new LocalAgent() } });
  const seen = [];
  const agent = await Agent.create({});
  await agent.send('List files', { onDelta: ({ update }) => void seen.push(update.type) });
  await new Promise(setImmediate);
  assert.deepEqual(seen, ['tool-call-started', 'tool-call-completed']);
  const [run, tool] = spans();
  assertAttributes(run, {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.id': 'agent-1',
    'gen_ai.conversation.id': 'agent-1',
    'gen_ai.usage.input_tokens': 12,
    'gen_ai.usage.output_tokens': 5,
    'gen_ai.output.messages': [
      { role: 'assistant', parts: [{ type: 'text', content: 'One file' }] },
    ],
  });
  assert.equal(tool.parent, run.id);
  assertAttributes(tool, {
    'gen_ai.tool.name': 'shell',
    'gen_ai.tool.call.arguments': { command: 'ls' },
    'gen_ai.tool.call.result': { value: { stdout: 'a.txt' } },
  });
});

it('records browser-use', async () => {
  class Controller {
    async act(action) {
      return action.click ? { error: 'gone' } : { extracted_content: 'Opened' };
    }
  }
  class Agent {
    task = 'Find it';
    session_id = 's-1';
    llm = { model: 'gpt-4o' };
    async run() {
      const controller = new Controller();
      await controller.act({ open: { url: 'https://example.com' } });
      await controller.act({ click: { index: 1 } });
      return { final_result: () => 'Found', is_done: () => true, is_successful: () => true };
    }
  }
  patch('browser-use', { Agent, Controller });
  await new Agent().run();
  const [run, open, click] = spans();
  assertAttributes(run, {
    'gen_ai.agent.name': 'browser_use',
    'gen_ai.conversation.id': 's-1',
  });
  assertAttributes(open, {
    'gen_ai.tool.name': 'open',
    'gen_ai.tool.call.result': { value: { content: 'Opened' } },
  });
  assert.equal(open.parent, run.id);
  assert.equal(click.status.code, 2);
});

it('records a Transformers pipeline', async () => {
  class TextGenerationPipeline {
    model = { config: { _name_or_path: 'gpt2' } };
    async _call(text) {
      return [{ generated_text: `${text} is sunny` }];
    }
  }
  patch('transformers', { TextGenerationPipeline });
  await new TextGenerationPipeline()._call('Paris', { max_new_tokens: 5 });
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'text_completion',
    'gen_ai.provider.name': 'huggingface',
    'gen_ai.request.model': 'gpt2',
    'gen_ai.request.max_tokens': 5,
    'gen_ai.output.messages': [
      { role: 'assistant', parts: [{ type: 'text', content: ' is sunny' }] },
    ],
  });
});

it('records embeddings made by a Transformers pipeline', async () => {
  class FeatureExtractionPipeline {
    model = { config: { _name_or_path: 'all-MiniLM-L6-v2' } };
    async _call() {
      return { dims: [1, 384] };
    }
  }
  patch('transformers', { FeatureExtractionPipeline });
  await new FeatureExtractionPipeline()._call('Paris', { pooling: 'mean' });
  assertAttributes(onlySpan(), {
    'gen_ai.operation.name': 'embeddings',
    'gen_ai.request.model': 'all-MiniLM-L6-v2',
    'gen_ai.embeddings.dimension.count': 384,
  });
});
