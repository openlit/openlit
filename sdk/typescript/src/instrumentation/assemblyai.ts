/** AssemblyAI: transcription, speech and the LLM gateway. */
import { chatPatch, number, server, text, type Inference } from '../chat';
import { defineIntegration, type Call, type Patch } from '../integration';
import { finishTranscript, setCost, startMedia } from '../media';
import { pricing } from '../pricing';

const PROVIDER = 'assemblyai';
const findServer = ({ instance }: Call) => server(instance.params?.baseUrl);
const start = (call: Call, type: 'speech' | 'text', model: unknown, prompt?: unknown) =>
  startMedia(call, { provider: PROVIDER, type, model: model ?? '', prompt, server: findServer });

function finish(invocation: Inference, transcript: any, seconds: number | undefined): void {
  const model = text(transcript?.speech_model_used);
  if (text(transcript?.id)) invocation.setResponseId(transcript.id);
  if (model) invocation.setResponseModel(model);
  // A failed job is returned, not thrown.
  if (transcript?.status === 'error') {
    return invocation.fail({
      errorType: 'transcript_error',
      statusDescription: text(transcript.error),
    });
  }
  finishTranscript(invocation, { text: transcript?.text, duration: seconds }, model);
}

const transcripts: Patch<Inference> = {
  on: 'TranscriptService.prototype',
  method: ['transcribe', 'create'],
  start(call) {
    const [params, options] = call.args;
    // Submitting without waiting returns no transcript to record.
    if (options?.poll === false) return undefined;
    return start(call, 'text', params.speech_models?.[0] ?? params.speech_model);
  },
  finish: (invocation, transcript) =>
    finish(invocation, transcript, number(transcript?.audio_duration)),
};

const shortTranscripts: Patch<Inference> = {
  on: 'SyncTranscriber.prototype',
  method: 'transcribe',
  start: (call) => start(call, 'text', call.args[1]?.model),
  finish(invocation, transcript) {
    const milliseconds = number(transcript?.audio_duration_ms);
    finish(invocation, transcript, milliseconds && milliseconds / 1000);
  },
};

const speech: Patch<Inference> = {
  on: 'TextToSpeechService.prototype',
  method: 'synthesize',
  start(call) {
    const { params } = call;
    const prompt = text(params) ?? text(params.text);
    const model = text(params.model_id ?? params.model);
    const invocation = start(call, 'speech', model, prompt);
    if (prompt) setCost(invocation, pricing.audio(String(model), { characters: prompt.length }));
    return invocation;
  },
};

export default defineIntegration('assemblyai', [
  {
    name: 'assemblyai',
    patches: [
      transcripts,
      shortTranscripts,
      speech,
      chatPatch('LlmGatewayService.prototype', 'chatCompletions', PROVIDER, {
        server: findServer,
        response: ({ request_id, ...response }) => ({ ...response, id: request_id }),
      }),
    ],
  },
]);
