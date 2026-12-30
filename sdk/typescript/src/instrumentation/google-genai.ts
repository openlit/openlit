/**
 * Google Gen AI: chat, interactions, embeddings, images and video, on Gemini and on Vertex AI.
 *
 * It patches the methods that send requests. The public ones above them can send
 * several, when they run tools on their own.
 */
import { number, server, text, type Embedding } from '../chat';
import { finishGenerate, GenerateReader, modelName, startGenerate } from '../google';
import { interactionPatches } from '../google-interactions';
import { defineIntegration, type Call, type Patch } from '../integration';
import { setCost, startMedia } from '../media';
import { pricing } from '../pricing';

const MODELS = 'Models.prototype';

function client({ instance }: Call) {
  const apiClient = instance.apiClient ?? instance.parentClient;
  return {
    provider: apiClient.isVertexAI() ? 'gcp.vertex_ai' : 'gcp.gemini',
    server: server(apiClient.getBaseUrl?.()),
  };
}

const generate = (method: string, streaming: boolean): Patch => ({
  on: MODELS,
  method,
  start: (call) => startGenerate(call, { ...client(call), ...call.params, streaming }),
  finish: finishGenerate,
  stream: () => new GenerateReader(),
});

const embed: Patch<Embedding> = {
  on: MODELS,
  method: 'embedContentInternal',
  start(call) {
    const { provider, server } = client(call);
    return call.handler.startEmbedding({
      providerName: provider,
      requestModel: modelName(call.params.model),
      dimensionCount: number(call.params.config?.outputDimensionality),
      ...server,
    });
  },
  finish(invocation, response) {
    const counts: (number | undefined)[] = (response?.embeddings ?? []).map((item: any) =>
      number(item?.statistics?.tokenCount)
    );
    const known = counts.filter((count) => count !== undefined);
    const total =
      number(response?.usageMetadata?.promptTokenCount) ??
      (known.length ? known.reduce((sum, count) => sum + count, 0) : undefined);
    if (total !== undefined) invocation.setUsage(total);
  },
};

const media = (method: string, type: 'image' | 'video'): Patch => ({
  on: MODELS,
  method,
  start(call) {
    const { provider, server } = client(call);
    const { model, prompt, config } = call.params;
    const invocation = startMedia(call, {
      provider,
      type,
      model: modelName(model),
      prompt: text(prompt) ?? text(call.params.source?.prompt),
      server: () => server,
    });
    const seconds = number(config?.durationSeconds);
    if (type === 'video' && seconds) setCost(invocation, pricing.video(String(model), seconds));
    if (type === 'image') {
      const count = number(config?.numberOfImages) ?? 1;
      setCost(invocation, pricing.image(String(model), '1024x1024', 'standard', count));
    }
    return invocation;
  },
});

/** The package keeps this class to itself, so it is found through the client's getter. */
function interactions({ GoogleGenAI }: any): object | undefined {
  const getter = Object.getOwnPropertyDescriptor(GoogleGenAI.prototype, 'interactions')?.get;
  return getter && Object.getPrototypeOf(getter.call({}));
}

export default defineIntegration('google-genai', [
  {
    name: '@google/genai',
    versions: ['>=1.0.0'],
    patches: [
      generate('generateContentInternal', false),
      generate('generateContentStreamInternal', true),
      embed,
      media('generateImagesInternal', 'image'),
      media('editImageInternal', 'image'),
      media('generateVideosInternal', 'video'),
      ...interactionPatches(interactions, client),
    ],
  },
]);
