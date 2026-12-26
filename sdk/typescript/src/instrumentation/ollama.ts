/** Ollama: chat, text completions and embeddings. */
import { chatPatch, embeddingsPatch, server, type FindServer } from '../chat';
import { defineIntegration } from '../integration';

const PROVIDER = 'ollama';
const findServer: FindServer = ({ instance }) => server(instance?.config?.host);

const request = (params: any) => ({
  ...params,
  // A negative num_predict means no limit.
  max_tokens: params.options?.num_predict > 0 ? params.options.num_predict : undefined,
  ...params.options,
});

const usage = (response: any) => ({
  prompt_tokens: response?.prompt_eval_count,
  completion_tokens: response?.eval_count,
  cache_read_input_tokens: response?.prompt_eval_cached_count,
});

/** Read a message, or for `generate` the text that stands in for one. */
function message(response: any) {
  const {
    content = response?.response,
    thinking = response?.thinking,
    ...rest
  } = response?.message ?? {};
  return { ...rest, content, reasoning: thinking };
}

const shape = (part: 'message' | 'delta') => (response: any) => ({
  model: response?.model,
  usage: response?.done ? usage(response) : undefined,
  choices: [{ index: 0, finish_reason: response?.done_reason, [part]: message(response) }],
});

const options = {
  request,
  server: findServer,
  response: shape('message'),
  chunk: shape('delta'),
};

export default defineIntegration('ollama', [
  {
    name: 'ollama',
    versions: ['>=0.5.8'],
    patches: [
      chatPatch('Ollama.prototype', 'chat', PROVIDER, options),
      chatPatch('Ollama.prototype', 'generate', PROVIDER, {
        ...options,
        operation: 'text_completion',
      }),
      embeddingsPatch('Ollama.prototype', 'embed', PROVIDER, {
        server: findServer,
        response: (response) => ({ model: response?.model, usage: usage(response) }),
      }),
      embeddingsPatch('Ollama.prototype', 'embeddings', PROVIDER, { server: findServer }),
    ],
  },
]);
