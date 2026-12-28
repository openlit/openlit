/** Sarvam AI: chat, translation and speech. */
import { chatPatch, server, text, type FindServer, type Inference } from '../chat';
import { defineIntegration, type Patch } from '../integration';
import { setTextOutput, speechPatch, startMedia } from '../media';

const PROVIDER = 'sarvam';

const findServer: FindServer = ({ instance }) => {
  const { baseUrl, environment } = instance._options ?? {};
  return server(text(baseUrl) ?? text(environment?.base) ?? 'https://api.sarvam.ai');
};

/** The package keeps these classes to itself, so they are found through a client. */
const on = (resource: string) => (exports: any) =>
  Object.getPrototypeOf(new exports.SarvamAIClient({ apiSubscriptionKey: 'none' })[resource]);

const textPatch = (
  resource: string,
  method: string | string[],
  field: string
): Patch<Inference> => ({
  on: on(resource),
  method,
  start: (call) => {
    const { input, prompt } = call.params;
    const given = input ?? prompt;
    return startMedia(call, {
      provider: PROVIDER,
      type: 'text',
      prompt: given,
      server: findServer,
    });
  },
  finish(invocation, response) {
    if (text(response?.request_id)) invocation.setResponseId(response.request_id);
    setTextOutput(invocation, response?.[field]);
  },
});

const speech = speechPatch(on('textToSpeech'), ['convert', 'convertStream'], PROVIDER, {
  input: 'text',
  server: findServer,
});

export default defineIntegration('sarvam', [
  {
    name: 'sarvamai',
    patches: [
      chatPatch(on('chat'), ['completions', 'completionsV2'], PROVIDER, { server: findServer }),
      textPatch('text', 'translate', 'translated_text'),
      textPatch('text', 'transliterate', 'transliterated_text'),
      textPatch('speechToText', ['transcribe', 'translate'], 'transcript'),
      speech,
    ],
  },
]);
