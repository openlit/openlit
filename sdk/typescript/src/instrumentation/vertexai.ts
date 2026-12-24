/**
 * Vertex AI: Gemini through the older `@google-cloud/vertexai`.
 *
 * Google replaces it with `@google/genai`, which has its own instrumentation.
 */
import { server, text } from '../chat';
import { finishGenerate, GenerateReader, startGenerate } from '../google';
import { defineIntegration, type Call, type Patch } from '../integration';

function start(call: Call, streaming: boolean, contents: unknown) {
  const { instance: model, params } = call;
  const host = text(model.apiEndpoint) ?? `${model.location}-aiplatform.googleapis.com`;
  return startGenerate(call, {
    provider: 'gcp.vertex_ai',
    model: text(model.model ?? model.resourcePath)
      ?.split('/')
      .at(-1),
    contents,
    config: {
      systemInstruction: params.systemInstruction ?? model.systemInstruction,
      tools: params.tools ?? model.tools,
      ...(params.generationConfig ?? model.generationConfig),
    },
    server: server(`https://${host}`),
    streaming,
  });
}

const contents = ({ params }: Call) => params.contents ?? params;
/** A chat only sends what is new. The rest is in its history. */
const message = ({ instance, params }: Call) => [
  ...(instance.historyInternal ?? []),
  { role: 'user', parts: [params].flat() },
];

const patches = (on: string, methods: [string, string], read: typeof contents): Patch[] => [
  {
    on,
    method: methods[0],
    start: (call) => start(call, false, read(call)),
    finish: (invocation, result) => finishGenerate(invocation, result?.response),
  },
  {
    on,
    method: methods[1],
    start: (call) => start(call, true, read(call)),
    // The stream comes next to a promise of the whole response.
    observe(result, invocation, _, fail) {
      result.then(({ response }: any) => {
        response.then((value: unknown) => {
          const reader = new GenerateReader();
          reader.add(value);
          reader.finish(invocation);
          invocation.stop();
        }, fail);
      }, fail);
    },
  },
];

export default defineIntegration('vertexai', [
  {
    name: '@google-cloud/vertexai',
    patches: ['', 'Preview'].flatMap((suffix) => [
      ...patches(
        `GenerativeModel${suffix}.prototype`,
        ['generateContent', 'generateContentStream'],
        contents
      ),
      ...patches(`ChatSession${suffix}.prototype`, ['sendMessage', 'sendMessageStream'], message),
    ]),
  },
]);
