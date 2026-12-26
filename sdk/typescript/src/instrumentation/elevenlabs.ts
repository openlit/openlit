/** ElevenLabs: speech, dialogue, sound effects, voice changing and transcription. */
import { number, server, text, type Inference } from '../chat';
import { defineIntegration, type Call, type Patch } from '../integration';
import { finishTranscript, setCost, startMedia } from '../media';
import { pricing } from '../pricing';

function start(call: Call, type: 'speech' | 'text', options: any, prompt?: string): Inference {
  const { baseUrl } = call.instance._options ?? {};
  const invocation = startMedia(call, {
    provider: 'elevenlabs',
    type,
    model: options?.modelId ?? '',
    prompt,
    server: () => server(text(baseUrl) ?? 'https://api.elevenlabs.io'),
  });
  if (prompt) {
    setCost(invocation, pricing.audio(String(options?.modelId), { characters: prompt.length }));
  }
  return invocation;
}

/**
 * No resource's class is exported, so it is found on a client. The package has some
 * 7000 files, and looking for the right ones as they load would slow that down.
 */
const resource = (name: string, patch: Omit<Patch, 'on'>): Patch => ({
  ...patch,
  on: ({ ElevenLabsClient }) =>
    Object.getPrototypeOf(new ElevenLabsClient({ apiKey: 'none' })[name]),
});
const TIMED = ['convert', 'convertWithTimestamps', 'stream', 'streamWithTimestamps'];

export default defineIntegration('elevenlabs', [
  {
    name: '@elevenlabs/elevenlabs-js',
    patches: [
      resource('textToSpeech', {
        method: TIMED,
        start: (call) => start(call, 'speech', call.args[1], text(call.args[1]?.text)),
      }),
      resource('textToDialogue', {
        method: TIMED,
        start(call) {
          const lines: any[] = call.params.inputs ?? [];
          return start(
            call,
            'speech',
            call.params,
            lines.map((line) => line?.text ?? '').join('\n')
          );
        },
      }),
      resource('textToSoundEffects', {
        method: 'convert',
        start: (call) => start(call, 'speech', call.params, text(call.params.text)),
      }),
      resource('speechToSpeech', {
        method: ['convert', 'stream'],
        start: (call) => start(call, 'speech', call.args[1]),
      }),
      resource('speechToText', {
        method: 'convert',
        start: (call) => start(call, 'text', call.params),
        finish(invocation, response, { params }) {
          if (text(response?.transcriptionId)) invocation.setResponseId(response.transcriptionId);
          const duration = number(response?.audioDurationSecs);
          finishTranscript(invocation, { text: response?.text, duration }, params.modelId);
        },
      }),
    ],
  },
]);
