/**
 * Records speech, transcription, image and video calls.
 *
 * The conventions cover these as `generate_content` with an output type. They are
 * billed by character, second or image, so they are priced here rather than from
 * token counts.
 */
import {
  clientServer,
  inputMessages,
  number,
  outputMessage,
  text,
  type FindServer,
  type Inference,
} from './chat';
import type { Call, Patch } from './integration';
import { noteMedia } from './native';
import { defined } from './operation';
import { pricing } from './pricing';
import { ATTR_GEN_AI_OUTPUT_TYPE, GEN_AI_USAGE_COST } from './semconv';
import { captureSpan } from './upstream';

export interface MediaOptions {
  server?: FindServer;
  provider: string | ((call: Call) => string);
  type: 'image' | 'speech' | 'text' | 'video' | 'json';
  model?: unknown;
  prompt?: unknown;
}

/** Record a cost that token counts cannot give. */
export function setCost(invocation: Inference, cost: number | undefined): void {
  if (cost !== undefined) invocation.setAttribute(GEN_AI_USAGE_COST, cost);
}

/** Record plain text as the response. */
export function setTextOutput(invocation: Inference, output: unknown): void {
  const content = text(output);
  if (content) invocation.addOutputMessages([outputMessage([{ type: 'text', content }])]);
}

export function startMedia(call: Call, options: MediaOptions): Inference {
  const { provider, type, server = clientServer } = options;
  const prompt = text(options.prompt);
  const request = {
    providerName: typeof provider === 'string' ? provider : provider(call),
    operationName: 'generate_content',
    requestModel: text(options.model ?? call.params.model),
    inputMessages: prompt ? inputMessages(prompt) : undefined,
    attributes: { [ATTR_GEN_AI_OUTPUT_TYPE]: type },
    ...server(call),
  };
  const [invocation, span] = captureSpan(() => call.handler.startInference(request));
  if (span) noteMedia(span);
  return invocation;
}

type Provider = MediaOptions['provider'];

/** Text to speech, priced by character. */
export function speechPatch(
  on: Patch['on'],
  method: string | string[],
  provider: Provider,
  options: { input?: string; server?: FindServer } = {}
): Patch<Inference> {
  return {
    on,
    method,
    start(call) {
      const { model } = call.params;
      const input = call.params[options.input ?? 'input'];
      const { server } = options;
      const invocation = startMedia(call, { provider, type: 'speech', prompt: input, server });
      const characters = text(input)?.length;
      if (characters) setCost(invocation, pricing.audio(String(model), { characters }));
      return invocation;
    },
  };
}

/** Record a transcript, priced by the length of the audio. */
export function finishTranscript(invocation: Inference, response: any, model: unknown): void {
  setTextOutput(invocation, typeof response === 'string' ? response : response?.text);
  const usage = response?.usage;
  setTokens(invocation, usage);
  const seconds = number(usage?.seconds) ?? number(response?.duration);
  if (seconds !== undefined) setCost(invocation, pricing.audio(String(model), { seconds }));
}

/** Speech to text. */
export function transcriptPatch(
  on: Patch['on'],
  method: string,
  provider: Provider
): Patch<Inference> {
  return {
    on,
    method,
    start: (call) => startMedia(call, { provider, type: 'text', prompt: call.params.prompt }),
    finish: (invocation, response, { params }) =>
      finishTranscript(invocation, response, params.model),
    stream({ params }) {
      let last: unknown;
      return {
        // The last event carries the whole transcript.
        add(chunk) {
          if (chunk?.type === 'transcript.text.done') last = chunk;
          return Boolean(chunk?.delta);
        },
        finish: (invocation) => finishTranscript(invocation, last, params.model),
      };
    },
  };
}

/** Images, priced by size and quality. */
export function imagePatch(
  on: Patch['on'],
  method: string | string[],
  provider: Provider,
  server?: FindServer
): Patch<Inference> {
  return {
    on,
    method,
    start(call) {
      const { prompt, model, size, quality, n } = call.params;
      const invocation = startMedia(call, { provider, type: 'image', prompt, server });
      const cost = pricing.image(
        String(model),
        text(size) ?? '1024x1024',
        text(quality) ?? 'standard',
        number(n) ?? 1
      );
      setCost(invocation, cost);
      return invocation;
    },
    finish: (invocation, response) => setTokens(invocation, response?.usage),
    // Partial images come first. The event with the whole one has the usage.
    stream() {
      let last: any;
      return {
        add: (event) => void (last = event?.usage ? event : last),
        finish(invocation) {
          if (text(last?.model)) invocation.setResponseModel(last.model);
          setTokens(invocation, last?.usage);
        },
      };
    },
  };
}

/** Record usage given as `input_tokens` and `output_tokens`. */
export function setTokens(invocation: Inference, usage: any): void {
  invocation.setUsage(
    defined({
      inputTokenCount: number(usage?.input_tokens ?? usage?.inputTokens),
      outputTokenCount: number(usage?.output_tokens ?? usage?.outputTokens),
    })
  );
}
