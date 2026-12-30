/** Groq: chat, embeddings and audio. */
import { chatPatch, embeddingsPatch } from '../chat';
import { defineIntegration } from '../integration';
import { speechPatch, transcriptPatch } from '../media';

export default defineIntegration('groq', [
  {
    name: 'groq-sdk',
    patches: [
      chatPatch('Groq.Chat.Completions.prototype', 'create', 'groq'),
      embeddingsPatch('Groq.Embeddings.prototype', 'create', 'groq'),
      speechPatch('Groq.Audio.Speech.prototype', 'create', 'groq'),
      transcriptPatch('Groq.Audio.Transcriptions.prototype', 'create', 'groq'),
      transcriptPatch('Groq.Audio.Translations.prototype', 'create', 'groq'),
    ],
  },
]);
