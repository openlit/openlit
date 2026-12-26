/**
 * OpenAI, and Azure OpenAI: OpenTelemetry's instrumentation, with images, audio,
 * moderation and vector store search, which it leaves out.
 */
import type { MeterProvider, TracerProvider } from '@opentelemetry/api';
import { ATTR_SERVER_ADDRESS, ATTR_SERVER_PORT } from '@opentelemetry/semantic-conventions';
import { chatPatch, clientServer, number, text, type Inference } from '../chat';
import {
  defineIntegration,
  type Call,
  type Integration,
  type IntegrationConfig,
  type Patch,
} from '../integration';
import { imagePatch, setTextOutput, speechPatch, transcriptPatch } from '../media';
import { setDocuments, startRetrieval } from '../memory';
import { finishFetch, startFetch } from '../fetch';
import { defineClient, readResponses } from '../openai-compatible';
import type { Operation } from '../operation';
import { ATTR_OPENAI_API_TYPE } from '../semconv';

const provider = (baseURL?: string) =>
  baseURL?.includes('.azure.') ? 'azure.ai.openai' : 'openai';
const providerOf = ({ instance }: Call) => provider(instance?._client?.baseURL);

const Client = defineClient({
  library: 'openai',
  className: 'OpenAI',
  versions: ['>=4.19.0'],
  provider,
  chat: ['Chat.Completions'],
  embeddings: ['Embeddings'],
  responses: ['Responses'],
});

const moderation: Patch<Inference> = {
  on: 'OpenAI.Moderations.prototype',
  method: 'create',
  start: (call) =>
    chatPatch('', '', providerOf(call), {
      operation: 'moderation',
      request: ({ input, ...params }) => ({
        ...params,
        messages: [{ role: 'user', content: input }],
      }),
    }).start!(call),
  finish(invocation, response) {
    if (text(response?.id)) invocation.setResponseId(response.id);
    if (text(response?.model)) invocation.setResponseModel(response.model);
    const flagged = response?.results?.some((result: any) => result.flagged);
    setTextOutput(invocation, flagged ? 'flagged' : 'not flagged');
  },
};

const search: Patch<Operation> = {
  on: 'OpenAI.VectorStores.prototype',
  method: 'search',
  start(call) {
    const [source, params] = call.args;
    const { serverAddress, serverPort } = clientServer(call);
    return startRetrieval(call, {
      provider: providerOf(call),
      source,
      query: params?.query,
      topK: number(params?.max_num_results),
      attributes: { [ATTR_SERVER_ADDRESS]: serverAddress, [ATTR_SERVER_PORT]: serverPort },
    });
  },
  finish(invocation, page) {
    const found: any[] = page?.data ?? [];
    setDocuments(
      invocation,
      found.map(({ file_id, score }) => ({ id: file_id, score }))
    );
  },
};

const retrieve: Patch<Operation> = {
  on: 'OpenAI.Responses.prototype',
  method: 'retrieve',
  start(call) {
    const [id, params] = call.args;
    const { starting_after: cursor, stream: streaming } = params ?? {};
    const server = clientServer(call);
    const invocation = startFetch(call, {
      provider: providerOf(call),
      id,
      streaming,
      cursor,
      server,
    });
    return invocation?.setAttribute(ATTR_OPENAI_API_TYPE, 'responses');
  },
  finish: (invocation, response) => finishFetch(invocation, readResponses(response)),
  stream() {
    let last: any;
    return {
      add: (event) => void (last = event?.response ?? last),
      finish: (invocation) => finishFetch(invocation, readResponses(last)),
    };
  },
};

const Extras = defineIntegration('openai', [
  {
    name: 'openai',
    versions: ['>=4.19.0'],
    patches: [
      imagePatch('OpenAI.Images.prototype', ['generate', 'edit'], providerOf),
      speechPatch('OpenAI.Audio.Speech.prototype', 'create', providerOf),
      transcriptPatch('OpenAI.Audio.Transcriptions.prototype', 'create', providerOf),
      transcriptPatch('OpenAI.Audio.Translations.prototype', 'create', providerOf),
      moderation,
      search,
      retrieve,
    ],
  },
]);

/** Both, so that an app turns them on and off as one. */
export default class Instrumentation extends Client {
  private readonly extras: Integration;

  constructor(config?: IntegrationConfig) {
    super(config);
    this.extras = new Extras(config);
  }

  override setTracerProvider(tracerProvider: TracerProvider): void {
    super.setTracerProvider(tracerProvider);
    this.extras.setTracerProvider(tracerProvider);
  }

  override setMeterProvider(meterProvider: MeterProvider): void {
    super.setMeterProvider(meterProvider);
    this.extras.setMeterProvider(meterProvider);
  }

  override patchModule(exports: unknown): void {
    super.patchModule(exports);
    this.extras.patchModule(exports);
  }

  override disable(): void {
    super.disable();
    this.extras?.disable();
  }

  override enable(): void {
    super.enable();
    this.extras?.enable();
  }
}
