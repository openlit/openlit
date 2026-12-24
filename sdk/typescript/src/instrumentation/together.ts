/** Together AI: chat, text completions, embeddings, images and audio. */
import { chatPatch, embeddingsPatch, number, type Inference } from '../chat';
import { defineIntegration, type Patch } from '../integration';
import { setCost, speechPatch, startMedia, transcriptPatch } from '../media';
import { pricing } from '../pricing';

const PROVIDER = 'together';

const images: Patch<Inference> = {
  on: 'Together.Images.prototype',
  method: 'generate',
  start(call) {
    const { prompt, model, width, height, n } = call.params;
    const invocation = startMedia(call, { provider: PROVIDER, type: 'image', prompt });
    // Together charges by the megapixel.
    const pixels = (number(width) ?? 1024) * (number(height) ?? 1024) * (number(n) ?? 1);
    setCost(invocation, pricing.image(String(model), '1000000', 'standard', pixels / 1_000_000));
    return invocation;
  },
};

export default defineIntegration('together', [
  {
    name: 'together-ai',
    patches: [
      chatPatch('Together.Chat.Completions.prototype', 'create', PROVIDER),
      chatPatch('Together.Completions.prototype', 'create', PROVIDER, {
        operation: 'text_completion',
      }),
      embeddingsPatch('Together.Embeddings.prototype', 'create', PROVIDER),
      images,
      speechPatch('Together.Audio.Speech.prototype', 'create', PROVIDER),
      transcriptPatch('Together.Audio.Transcriptions.prototype', 'create', PROVIDER),
      transcriptPatch('Together.Audio.Translations.prototype', 'create', PROVIDER),
    ],
  },
]);
