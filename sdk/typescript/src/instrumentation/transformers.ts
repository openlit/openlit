/** Hugging Face Transformers: text generation and embeddings, which run in the app. */
import {
  inputMessages,
  messageParts,
  number,
  outputMessage,
  text,
  type Embedding,
  type Inference,
} from '../chat';
import { defineIntegration, type Patch } from '../integration';

const isChat = (value: any): boolean => Array.isArray(value) && value[0]?.role !== undefined;

const generate: Patch<Inference> = {
  on: 'TextGenerationPipeline.prototype',
  method: '_call',
  start({ handler, instance, args }) {
    const [input, options = {}] = args;
    // One prompt, or a batch of them.
    const prompts: any[] = Array.isArray(input) && !isChat(input) ? input : [input];
    return handler.startInference({
      providerName: 'huggingface',
      operationName: prompts.some(isChat) ? 'chat' : 'text_completion',
      requestModel: text(instance.model?.config?._name_or_path),
      requestOptions: {
        maxTokens: number(options.max_new_tokens),
        temperature: number(options.temperature),
        topP: number(options.top_p),
        topK: number(options.top_k),
      },
      inputMessages: prompts.flatMap(inputMessages),
    });
  },
  finish(invocation, results, { args }) {
    const [input] = args;
    // A batch gives a list of answers for each prompt.
    const isBatch = Array.isArray(results?.[0]);
    const answers = (isBatch ? results : [results]).flatMap((group: any[], index: number) =>
      group.map(({ generated_text: generated }) => {
        if (Array.isArray(generated)) return outputMessage(messageParts(generated.at(-1)));
        // Text comes back with the prompt in front.
        const prompt = String(isBatch ? input[index] : input);
        const content = generated.startsWith(prompt) ? generated.slice(prompt.length) : generated;
        return outputMessage([{ type: 'text', content }]);
      })
    );
    invocation.addOutputMessages(answers);
  },
};

const embed: Patch<Embedding> = {
  on: 'FeatureExtractionPipeline.prototype',
  method: '_call',
  start: ({ handler, instance }) =>
    handler.startEmbedding({
      providerName: 'huggingface',
      requestModel: text(instance.model?.config?._name_or_path),
    }),
  finish(invocation, tensor) {
    const dimensions = number(tensor?.dims?.at(-1));
    if (dimensions !== undefined) invocation.setDimensionCount(dimensions);
  },
};

export default defineIntegration('transformers', [
  { name: '@huggingface/transformers', patches: [generate, embed] },
]);
