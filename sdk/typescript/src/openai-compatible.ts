/**
 * OpenTelemetry's OpenAI instrumentation, for every client that works like OpenAI's.
 *
 * Several providers' clients are generated from the same template, with the same
 * requests, responses and streams. This records them with the same code, and adds
 * what that code leaves out: tool definitions and service tiers.
 */
import type { Attributes } from '@opentelemetry/api';
import type { InputMessages, OutputMessages, TelemetryHandler } from '@opentelemetry/genai-util';
import {
  InstrumentationNodeModuleDefinition,
  type InstrumentationModuleDefinition,
} from '@opentelemetry/instrumentation';
import { OpenAIInstrumentation } from '@opentelemetry/instrumentation-openai';
import { contentParts, setServiceTier, text, toolDefinitions, type ToolDefinition } from './chat';
import type { Fetched } from './fetch';
import { observeDerived, type IntegrationConfig } from './integration';
import {
  GEN_AI_REQUEST_SERVICE_TIER,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  ATTR_OPENAI_API_TYPE,
  ATTR_OPENAI_RESPONSE_SYSTEM_FINGERPRINT,
} from './semconv';

type Inference = ReturnType<TelemetryHandler['startInference']>;
type Embedding = ReturnType<TelemetryHandler['startEmbedding']>;
type Method = (...args: any[]) => any;

/** What the OpenAI instrumentation keeps private. `tests/upstream.test.mjs` checks these. */
interface Internals {
  _getTelemetryHandler(): TelemetryHandler;
  _startChatCompletionsInvocation(handler: TelemetryHandler, ...args: any[]): Inference;
  _startResponsesInvocation(handler: TelemetryHandler, ...args: any[]): Inference;
  _startEmbeddingsInvocation(handler: TelemetryHandler, ...args: any[]): Embedding;
  _observeResponse(promise: any, invocation: any, onParsed: (value: any) => void): void;
  _failInvocation(invocation: any, error: unknown): void;
  _attachStreamTelemetry(...args: any[]): any;
  _onChatCompletionsCreateResult(invocation: Inference, result: any): void;
  _applyResponsesMetadataAndContent(invocation: Inference, result: any, ...rest: any[]): void;
  _getPatchedChatCompletionsCreate(): (original: Method) => Method;
  _getPatchedEmbeddingsCreate(): (original: Method) => Method;
  _getPatchedResponsesCreate(): (original: Method) => Method;
}
export const INTERNALS = [
  '_getTelemetryHandler',
  '_startChatCompletionsInvocation',
  '_startResponsesInvocation',
  '_startEmbeddingsInvocation',
  '_observeResponse',
  '_failInvocation',
  '_attachStreamTelemetry',
  '_onChatCompletionsCreateResult',
  '_applyResponsesMetadataAndContent',
  '_getPatchedChatCompletionsCreate',
  '_getPatchedEmbeddingsCreate',
  '_getPatchedResponsesCreate',
] as const satisfies readonly (keyof Internals)[];

export interface Client {
  /** The package apps import. */
  library: string;
  /** Its client class, which has the resources as static properties. */
  className: string;
  versions?: string[];
  /** Picks the provider for a call, from its base URL and what the method is on. */
  provider: string | ((baseURL: string | undefined) => string);
  /** Paths to the resources whose `create` to record. */
  chat?: string[];
  embeddings?: string[];
  responses?: string[];
}

export type ClientInstrumentation = new (
  config?: IntegrationConfig
) => InstanceType<typeof OpenAIInstrumentation> & { patchModule(exports: unknown): void };

/** Record a client that works like OpenAI's. */
export function defineClient(client: Client): ClientInstrumentation {
  const Base = OpenAIInstrumentation as unknown as new (config?: object) => any;

  class CompatibleInstrumentation extends Base {
    protected init(): InstrumentationModuleDefinition[] {
      return [
        Object.assign(
          new InstrumentationNodeModuleDefinition(
            client.library,
            client.versions ?? ['>=0.0.0'],
            (exports) => {
              this.patchModule(exports);
              return exports;
            }
          ),
          { includePrerelease: true }
        ),
      ];
    }

    patchModule(exports: any): void {
      const Client = exports[client.className] ?? exports.default ?? exports;
      const internals = this as unknown as Internals;
      const patches = [
        [client.chat, internals._getPatchedChatCompletionsCreate()],
        [client.embeddings, internals._getPatchedEmbeddingsCreate()],
        [client.responses, internals._getPatchedResponsesCreate()],
      ] as const;
      for (const [paths = [], patch] of patches) {
        for (const path of paths) {
          const resource = path.split('.').reduce((value, name) => value?.[name], Client);
          if (resource?.prototype?.create) this._wrap(resource.prototype, 'create', patch);
        }
      }
    }

    private providerOf(baseURL?: string): string {
      return typeof client.provider === 'string' ? client.provider : client.provider(baseURL);
    }

    _startChatCompletionsInvocation(handler: TelemetryHandler, params: any, url?: string) {
      const provider = this.providerOf(url);
      const attributes = requestAttributes(params);
      if (provider.endsWith('openai')) attributes[ATTR_OPENAI_API_TYPE] = 'chat_completions';
      return super._startChatCompletionsInvocation(
        withProvider(handler, provider, attributes, params.messages),
        params,
        url
      );
    }

    _startResponsesInvocation(handler: TelemetryHandler, params: any, url?: string) {
      return super._startResponsesInvocation(
        withProvider(
          handler,
          this.providerOf(url),
          { ...requestAttributes(params, true), [ATTR_OPENAI_API_TYPE]: 'responses' },
          params.input
        ),
        params,
        url
      );
    }

    _startEmbeddingsInvocation(handler: TelemetryHandler, params: any, url?: string) {
      return super._startEmbeddingsInvocation(
        withProvider(handler, this.providerOf(url)),
        params,
        url
      );
    }

    _observeResponse(promise: any, invocation: any, onParsed: (value: any) => void) {
      let parsed = false;
      const done = (value: any) => {
        if (parsed) return;
        parsed = true;
        onParsed(iterableOf(value));
      };
      observeDerived(promise, done, (error) => super._failInvocation(invocation, error));
      super._observeResponse(promise, invocation, done);
    }

    _attachStreamTelemetry(promise: any, handler: any, invocation: any, createOptions: any) {
      return super._attachStreamTelemetry(promise, handler, invocation, () => {
        const options = createOptions();
        return {
          ...options,
          onChunk(chunk: any) {
            recordAnswer(invocation, chunk);
            return options.onChunk(chunk);
          },
          // What came before a failure was paid for, and tells what went wrong.
          onError: () => options.onEnd(),
        };
      });
    }

    _onChatCompletionsCreateResult(invocation: Inference, result: any) {
      recordAnswer(invocation, result);
      super._onChatCompletionsCreateResult(invocation, result);
    }

    _applyResponsesMetadataAndContent(invocation: Inference, result: any, ...rest: any[]) {
      recordAnswer(invocation, result);
      super._applyResponsesMetadataAndContent(invocation, result, ...rest);
    }
  }
  return CompatibleInstrumentation as unknown as ClientInstrumentation;
}

/**
 * OpenAI 7 gives each chat stream an iterator of its own, and no longer reads the
 * factory the instrumentation wraps. Hand over something it wraps the other way.
 */
function iterableOf(value: any): unknown {
  if (typeof value !== 'object' || !value || !Object.hasOwn(value, Symbol.asyncIterator)) {
    return value;
  }
  const source = {
    controller: value.controller,
    [Symbol.asyncIterator]: value[Symbol.asyncIterator].bind(value),
  };
  value[Symbol.asyncIterator] = () => source[Symbol.asyncIterator]();
  return source;
}

/** Read a response of the Responses API, with the code that records creating one. */
export function readResponses(response: any): Fetched {
  const fetched: Fetched = {
    model: text(response?.model),
    status: text(response?.status),
    serviceTier: text(response?.service_tier),
    system: contentParts(response?.instructions),
    tools: responseTools(response?.tools),
  };
  const target = {
    shouldCaptureContent: () => true,
    setFinishReasons: (reasons: string[]) => (fetched.finishReasons = reasons),
    addOutputMessages: (messages: OutputMessages) => (fetched.output = messages),
  };
  const ignoring = new Proxy(target, { get: (own: any, name) => own[name] ?? (() => {}) });
  (OpenAIInstrumentation.prototype as unknown as Internals)._applyResponsesMetadataAndContent(
    ignoring as Inference,
    response
  );
  return fetched;
}

/** Start the same invocations for another provider, with attributes of ours. */
function withProvider(
  handler: TelemetryHandler,
  providerName: string,
  extra?: Attributes,
  input?: unknown
): TelemetryHandler {
  const adapted: TelemetryHandler = Object.create(handler);
  adapted.startInference = (options) => {
    fillBlobs(options.inputMessages, input);
    return handler.startInference({
      ...options,
      providerName,
      attributes: { ...extra, ...options.attributes },
    });
  };
  adapted.startEmbedding = (options) => handler.startEmbedding({ ...options, providerName });
  return adapted;
}

function requestAttributes(params: any, hosted = false): Attributes {
  const attributes: Attributes = {};
  const tools = hosted ? responseTools(params?.tools) : toolDefinitions(params?.tools);
  if (tools) attributes[ATTR_GEN_AI_TOOL_DEFINITIONS] = JSON.stringify(tools);
  if (typeof params?.service_tier === 'string') {
    attributes[GEN_AI_REQUEST_SERVICE_TIER] = params.service_tier;
  }
  return attributes;
}

/** Also has the tools OpenAI runs, which have a type and no name. */
function responseTools(tools: unknown): ToolDefinition[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const found = tools.flatMap((tool) => {
    const own = toolDefinitions([tool]);
    if (own) return own;
    return text(tool?.type) ? [{ type: tool.type, name: tool.type }] : [];
  });
  return found.length ? found : undefined;
}

/** What the instrumentation leaves out of a response, or of a piece of one. */
function recordAnswer(invocation: Inference, result: any): void {
  const fingerprint = text(result?.system_fingerprint);
  if (fingerprint) {
    invocation.setAttribute(ATTR_OPENAI_RESPONSE_SYSTEM_FINGERPRINT, fingerprint);
    invocation.setMetricAttribute(ATTR_OPENAI_RESPONSE_SYSTEM_FINGERPRINT, fingerprint);
  }
  // The Responses API streams whole responses inside its events.
  const tier = text(result?.service_tier) ?? text(result?.response?.service_tier);
  if (tier) setServiceTier(invocation, tier);
}

/** The base64 data in a request, in the order it is in. */
function inlineData(value: any): string[] {
  if (Array.isArray(value)) return value.flatMap(inlineData);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (typeof item !== 'string') return inlineData(item);
    if (/^(url|(image|file)_(url|data))$/.test(key)) {
      const start = /^data:[^,]*;base64,/i.exec(item)?.[0].length;
      if (start !== undefined) return [item.slice(start)];
      return key === 'file_data' ? [item] : [];
    }
    const isData =
      (key === 'data' && value.format) ||
      (key === 'result' && value.type === 'image_generation_call');
    return isData ? [item] : [];
  });
}

function blobsIn(value: any): { content: unknown }[] {
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) return [];
  if (value.type === 'blob') return [value];
  return Object.values(value).flatMap(blobsIn);
}

/** Put back the images, audio and files that the instrumentation leaves out of a request. */
function fillBlobs(messages: InputMessages | undefined, request: unknown): void {
  const blobs = blobsIn(messages);
  if (!blobs.length) return;
  const data = inlineData(request);
  // Never the wrong one: they only match when each has a place.
  if (blobs.length === data.length) blobs.forEach((blob, index) => (blob.content = data[index]));
}
