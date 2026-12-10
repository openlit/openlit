import S from '../../semantic-convention';
import { SpeechSpan, observeStream } from './speech';

type Call = (...args: any[]) => any;
type Wrap = (object: any, name: string, decorate: (call: Call) => Call) => void;

export function instrumentTimbre(client: any, wrap: Wrap,
  start: (model: string, transport: string, operation: string) => SpeechSpan) {
  const synthesis = (model: string, transport: string, input: any) => {
    const span = start(model, transport, 'text_to_speech');
    const voice = input.voice ?? (typeof input.text === 'string'
      ? (model === 'timbre-v3.0' ? 'Shivani' : 'Nalini') : undefined);
    span.set(S.GEN_AI_REQUEST_AUDIO_VOICE, voice);
    const language = input.language ?? 'auto';
    span.set('gen_ai.request.audio.language', /^[a-z]{2}$/i.test(language) ? language.toLowerCase() + '-IN' : language);
    span.text(S.GEN_AI_INPUT_MESSAGES, 'user', input.text);
    // Gnani bills Unicode characters, including expressive tags.
    const count = typeof input.text === 'string' ? Array.from(input.text).length : undefined;
    span.set('gnani.tts.input.characters', count);
    return { span, units: count === undefined ? undefined : count / 1000 };
  };

  const streamAudio = (call: Call, transport: string) => async (input: any) => {
    const { span, units } = synthesis(input.model, transport, input);
    try {
      const audio = await span.active(() => call(input));
      return observeStream(audio, () => span.chunk(),
        (error, complete) => span.finish(error, complete ? units : undefined));
    } catch (error) { span.finish(error); throw error; }
  };

  wrap(client.tts, 'stream', call => streamAudio(call, 'sse'));
  // One connection can synthesize multiple utterances.
  wrap(client.tts?.realtime, 'connect', connect => async (...args) => {
    const session = await connect(...args);
    wrap(session, 'synthesize', call => streamAudio(call, 'websocket'));
    return session;
  });
  for (const factory of ['speech', 'speechModel']) {
    wrap(client, factory, make => (model: string) => {
      const result = make(model);
      for (const method of ['doGenerate', 'doStream']) {
        wrap(result, method, call => async input => {
          const streaming = method === 'doStream';
          const { span, units } = synthesis(model, streaming ? 'sse' : 'rest', input);
          try {
            const response = await span.active(() => call(input));
            if (streaming) {
              // Do not drain the application's input stream to estimate character usage.
              response.stream = observeStream<any>(response.stream, part => {
                if (part.type === 'audio') span.chunk();
                if (part.type === 'error') span.finish(new Error());
              }, (error, complete) => span.finish(error, complete ? units : undefined));
            } else {
              span.set(S.GEN_AI_RESPONSE_MODEL, response.response?.modelId);
              span.finish(undefined, units);
            }
            return response;
          } catch (error) { span.finish(error); throw error; }
        });
      }
      return result;
    });
  }
}
