/** Hugging Face Inference: chat, text generation, embeddings, images and speech. */
import { chatPatch, embeddingsPatch, server, type FindServer } from '../chat';
import { defineIntegration, type LibraryModule, type Patch } from '../integration';
import { startMedia, transcriptPatch } from '../media';

const PROVIDER = 'huggingface';
const findServer: FindServer = ({ params }) =>
  server(params.endpointUrl ?? 'https://router.huggingface.co');

const generation = {
  operation: 'text_completion',
  server: findServer,
  request: ({ inputs, parameters, ...rest }: any) => ({
    ...rest,
    ...parameters,
    prompt: inputs,
    max_tokens: parameters?.max_new_tokens,
  }),
};
const details = (value: any) => ({
  usage: value && {
    prompt_tokens: value.prefill?.length || undefined,
    completion_tokens: value.generated_tokens,
  },
  finish_reason: value?.finish_reason === 'eos_token' ? 'stop' : value?.finish_reason,
});

/** Hugging Face charges for time on its machines, so these have no price. */
const fromText = (method: string, type: 'image' | 'speech'): Patch => ({
  on: '',
  method,
  start: (call) =>
    startMedia(call, { provider: PROVIDER, type, prompt: call.params.inputs, server: findServer }),
});

/** The client copies these functions, so each is patched in the file it comes from. */
function task(file: string, patch: (method: string) => Patch): LibraryModule {
  const method = file.slice(file.lastIndexOf('/') + 1);
  return {
    name: '@huggingface/inference',
    versions: ['>=3.0.0'],
    files: ['commonjs', 'esm'].map((format) => `dist/${format}/tasks/${file}.js`),
    patches: [patch(method)],
  };
}

export default defineIntegration('huggingface', [
  task('nlp/chatCompletion', (method) => chatPatch('', method, PROVIDER, { server: findServer })),
  task('nlp/chatCompletionStream', (method) =>
    chatPatch('', method, PROVIDER, { server: findServer, streaming: true })
  ),
  task('nlp/textGeneration', (method) =>
    chatPatch('', method, PROVIDER, {
      ...generation,
      response(answer) {
        const { usage, finish_reason } = details(answer?.details);
        return { usage, choices: [{ text: answer?.generated_text, finish_reason }] };
      },
    })
  ),
  task('nlp/textGenerationStream', (method) =>
    chatPatch('', method, PROVIDER, {
      ...generation,
      streaming: true,
      chunk({ token, details: totals }) {
        const { usage, finish_reason } = details(totals);
        return { usage, choices: [{ text: token?.special ? '' : token?.text, finish_reason }] };
      },
    })
  ),
  task('nlp/featureExtraction', (method) =>
    embeddingsPatch('', method, PROVIDER, { server: findServer })
  ),
  task('cv/textToImage', (method) => fromText(method, 'image')),
  task('audio/textToSpeech', (method) => fromText(method, 'speech')),
  task('audio/automaticSpeechRecognition', (method) => transcriptPatch('', method, PROVIDER)),
]);
