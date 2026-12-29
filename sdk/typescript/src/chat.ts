/**
 * Reads chat requests and responses in the OpenAI shape most providers share.
 *
 * Providers with their own shape reuse the helpers and write only what differs.
 */
import type {
  InputMessages,
  MessagePart,
  OutputMessages,
  TelemetryHandler,
} from '@opentelemetry/genai-util';
import type { Call, Patch, StreamReader } from './integration';
import { defined } from './operation';
import {
  ATTR_GEN_AI_AGENT_ID,
  ATTR_GEN_AI_OUTPUT_TYPE,
  GEN_AI_REQUEST_SERVICE_TIER,
  GEN_AI_RESPONSE_SERVICE_TIER,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
} from './semconv';

export type Inference = ReturnType<TelemetryHandler['startInference']>;
export type Embedding = ReturnType<TelemetryHandler['startEmbedding']>;
export type Agent = ReturnType<TelemetryHandler['startLocalAgent']>;
export type RemoteAgent = ReturnType<TelemetryHandler['startRemoteAgent']>;
export type Tool = ReturnType<TelemetryHandler['startTool']>;
type InferenceOptions = Parameters<TelemetryHandler['startInference']>[0];

export interface ToolDefinition {
  type: string;
  name: string;
  description?: string;
  parameters?: unknown;
}

export function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function number(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** The server attributes the handler takes, from a base URL. */
export function server(url: unknown): { serverAddress?: string; serverPort?: number } {
  try {
    const { hostname, port, protocol } = new URL(String(url));
    return {
      serverAddress: hostname,
      serverPort: Number(port) || (protocol === 'http:' ? 80 : 443),
    };
  } catch {
    return {};
  }
}

/** The server of a client, whose resources keep it in `_client`. */
export function clientServer({ instance }: Call): ReturnType<typeof server> {
  return server(instance?._client?.baseURL ?? instance?.baseURL);
}

/** Describe a part that is not text, without the bytes in it. */
function otherPart(item: any): MessagePart | undefined {
  const kind = text(item?.type);
  if (!kind) return undefined;
  const mime_type = text(item.mime_type ?? item.mimeType ?? item.source?.media_type);
  if (['image', 'audio', 'input_audio', 'video'].includes(kind)) {
    const modality = kind.replace('input_', '');
    return defined({ type: 'blob', mime_type, modality }) as MessagePart;
  }
  if (kind === 'resource_link' && item.uri) {
    return defined({ type: 'uri', mime_type, modality: 'document', uri: String(item.uri) });
  }
  const file_id = text(item.file_id ?? item.file?.file_id);
  if (file_id) return defined({ type: 'file', mime_type, modality: 'document', file_id });
  return { type: '_OTHER', type_original: kind };
}

function imagePart(image: unknown): MessagePart | undefined {
  const url = text(image) ?? text((image as { url?: unknown } | undefined)?.url);
  if (!url) return undefined;
  const data = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  if (!data) return { type: 'uri', modality: 'image', uri: url };
  return {
    type: 'blob',
    mime_type: data[1]!,
    modality: 'image',
    // As it is: the conventions want the bytes in base64 too.
    content: data[2]!,
  } as MessagePart;
}

/** Convert message content: text, or a list of parts. */
export function contentParts(content: unknown): MessagePart[] {
  if (typeof content === 'string') return content ? [{ type: 'text', content }] : [];
  // Reading an iterator here would use up the app's own input.
  if (!Array.isArray(content)) return [];
  const parts: (MessagePart | undefined)[] = content.map((item) => {
    if (typeof item === 'string') return { type: 'text', content: item };
    if (typeof item?.text === 'string') return { type: 'text', content: item.text };
    if (typeof item?.thinking === 'string') return { type: 'reasoning', content: item.thinking };
    if (item?.type === 'tool_use') return toolCall(item.name, item.input, item.id);
    if (item?.type === 'tool_result') {
      const id = text(item.tool_use_id);
      return defined({ type: 'tool_call_response', id, response: item.content ?? null });
    }
    const image = item?.image_url ?? item?.imageUrl;
    return image ? imagePart(image) : otherPart(item);
  });
  return parts.filter((part) => part !== undefined);
}

/**
 * Convert a tool's result that is made of content blocks. `value` is the structured
 * data a tool returns next to them.
 */
export function toolResult(content: unknown, value?: unknown): unknown {
  if (typeof content === 'string') return content;
  const parts = contentParts(content);
  if (value == null && !parts.length) return undefined;
  return defined({ value, parts: parts.length ? parts : undefined });
}

/** Build a tool call, decoding arguments sent as JSON text. */
export function toolCall(name: unknown, args: unknown, id?: unknown): MessagePart {
  return defined({
    type: 'tool_call',
    id: text(id),
    name: text(name) ?? '',
    arguments: parseJson(args),
  });
}

export function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** Convert everything one message carries. */
export function messageParts(message: any): MessagePart[] {
  const parts: MessagePart[] = [];
  const reasoning = text(message?.reasoning_content) ?? text(message?.reasoning);
  if (reasoning) parts.push({ type: 'reasoning', content: reasoning });
  if (message?.role === 'tool') {
    const id = text(message.tool_call_id ?? message.toolCallId);
    parts.push(defined({ type: 'tool_call_response', id, response: message.content ?? null }));
  } else {
    parts.push(...contentParts(message?.content));
  }
  for (const call of message?.tool_calls ?? message?.toolCalls ?? []) {
    parts.push(toolCall(call?.function?.name, call?.function?.arguments, call?.id));
  }
  return parts;
}

/** Convert a request's messages. */
export function inputMessages(messages: unknown): InputMessages {
  if (typeof messages === 'string') return [{ role: 'user', parts: contentParts(messages) }];
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => ({
    role: text(message?.role) ?? 'user',
    parts: messageParts(message),
  }));
}

/** Convert tools, nested under `function` or flat. */
export function toolDefinitions(tools: unknown): ToolDefinition[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const found = tools
    .map((tool) => tool?.function ?? tool)
    .filter((tool) => text(tool?.name))
    .map((tool) =>
      defined({
        type: 'function',
        name: tool.name as string,
        description: text(tool.description),
        parameters: tool.parameters ?? tool.input_schema ?? tool.inputSchema,
      })
    );
  return found.length ? found : undefined;
}

/** Record tools on a model call, which the handler has no option for. */
export function setTools(invocation: Inference, tools: unknown): void {
  const definitions = toolDefinitions(tools);
  if (definitions) {
    invocation.setAttribute(ATTR_GEN_AI_TOOL_DEFINITIONS, JSON.stringify(definitions));
  }
}

/** What the conventions call the finish reasons of OpenAI and Anthropic. */
const FINISH_REASONS: Record<string, string> = {
  tool_calls: 'tool_call',
  function_call: 'tool_call',
  tool_use: 'tool_call',
  tooluse: 'tool_call',
  end_turn: 'stop',
  endturn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
};

/** Use the conventions' name for a finish reason. */
export function finishReason(value: unknown): string | undefined {
  const reason = text(value)?.toLowerCase().replaceAll('-', '_');
  return reason && (FINISH_REASONS[reason] ?? reason);
}

/** Record why each choice ended, if the provider says so. */
export function setFinishReasons(
  invocation: { setFinishReasons(reasons: string[]): unknown },
  reasons: (string | undefined)[]
): void {
  const known = reasons.filter((reason) => reason !== undefined);
  if (known.length) invocation.setFinishReasons(known);
}

/** One message a model wrote. */
export function outputMessage(
  parts: MessagePart[],
  finish_reason?: string,
  role = 'assistant'
): OutputMessages[number] {
  return defined({ role, parts, finish_reason });
}

/** The options for a chat request, in either spelling: `max_tokens` or `maxTokens`. */
export function requestOptions(params: any): InferenceOptions['requestOptions'] {
  const pick = (snake: string) =>
    params?.[snake] ?? params?.[snake.replace(/_(\w)/g, (_, letter) => letter.toUpperCase())];
  const stop = pick('stop') ?? pick('stop_sequences');
  return defined({
    temperature: number(pick('temperature')),
    topP: number(pick('top_p')) ?? number(params?.p),
    topK: number(pick('top_k')) ?? number(params?.k),
    maxTokens: number(pick('max_completion_tokens') ?? pick('max_tokens')),
    stopSequences: stop == null ? undefined : [stop].flat().map(String),
    frequencyPenalty: number(pick('frequency_penalty')),
    presencePenalty: number(pick('presence_penalty')),
    choiceCount: number(params?.n),
    seed: number(params?.seed ?? pick('random_seed')),
    stream: params?.stream ? true : undefined,
    reasoningLevel: text(pick('reasoning_effort')),
  });
}

/** Record token counts. Input tokens include the cached ones. */
export function setUsage(invocation: Inference, usage: any): void {
  if (!usage) return;
  const inputDetails = usage.prompt_tokens_details ?? usage.promptTokensDetails;
  const outputDetails = usage.completion_tokens_details ?? usage.completionTokensDetails;
  invocation.setUsage({
    inputTokenCount: number(usage.prompt_tokens ?? usage.promptTokens),
    outputTokenCount: number(usage.completion_tokens ?? usage.completionTokens),
    cacheReadTokenCount: number(
      inputDetails?.cached_tokens ?? inputDetails?.cachedTokens ?? usage.cache_read_input_tokens
    ),
    cacheWriteTokenCount: number(usage.cache_created_input_tokens),
    reasoningTokenCount: number(outputDetails?.reasoning_tokens ?? outputDetails?.reasoningTokens),
  });
}

/** The conventions have the tier that served a call on its metrics too. */
export function setServiceTier(
  invocation: {
    [K in 'setAttribute' | 'setMetricAttribute']: (key: string, value: string) => unknown;
  },
  tier: string
): void {
  invocation.setAttribute(GEN_AI_RESPONSE_SERVICE_TIER, tier);
  invocation.setMetricAttribute(GEN_AI_RESPONSE_SERVICE_TIER, tier);
}

function setResponse(invocation: Inference, response: any): void {
  if (text(response?.id)) invocation.setResponseId(response.id);
  if (text(response?.model)) invocation.setResponseModel(response.model);
  const tier = text(response?.service_tier);
  if (tier) setServiceTier(invocation, tier);
  setUsage(invocation, response?.usage);
}

/** Record a complete response. */
export function readResponse(invocation: Inference, response: any): void {
  setResponse(invocation, response);
  const choices: any[] = Array.isArray(response?.choices) ? response.choices : [];
  const reason = (choice: any) => finishReason(choice?.finish_reason ?? choice?.finishReason);
  setFinishReasons(invocation, choices.map(reason));
  invocation.addOutputMessages(
    choices.map((choice) =>
      outputMessage(
        messageParts(choice?.message ?? { content: choice?.text }),
        reason(choice),
        text(choice?.message?.role)
      )
    )
  );
}

interface StreamedTool {
  id?: string;
  name?: string;
  arguments: string;
}

/** Find the tool call that a piece belongs to. Some providers do not number them. */
function toolOf(tools: Map<number, StreamedTool>, call: any): StreamedTool {
  let index: number | undefined = number(call?.index);
  if (index === undefined) {
    const known = [...tools].find(([, tool]) => tool.id !== undefined && tool.id === call?.id);
    const last = Math.max(-1, ...tools.keys());
    index = known?.[0] ?? (last < 0 || call?.id || text(call?.function?.name) ? last + 1 : last);
  }
  const tool = tools.get(index) ?? { arguments: '' };
  tools.set(index, tool);
  return tool;
}

interface StreamedChoice {
  text: string;
  reasoning: string;
  tools: Map<number, StreamedTool>;
  finish?: string;
}

/** Puts a streamed response back together. */
export class ChatStream implements StreamReader<Inference> {
  private readonly response: Record<string, unknown> = {};
  private readonly choices = new Map<number, StreamedChoice>();

  add(chunk: any): boolean {
    let hasOutput = false;
    for (const key of ['id', 'model', 'service_tier']) this.response[key] ??= chunk?.[key];
    // Groq's streams have it under a key of their own.
    this.response.usage = chunk?.usage ?? this.response.usage ?? chunk?.x_groq?.usage;
    for (const choice of chunk?.choices ?? []) {
      const index = choice?.index ?? 0;
      const state: StreamedChoice = this.choices.get(index) ?? {
        text: '',
        reasoning: '',
        tools: new Map(),
      };
      this.choices.set(index, state);
      state.finish = finishReason(choice?.finish_reason ?? choice?.finishReason) ?? state.finish;
      const delta = choice?.delta ?? { content: choice?.text };
      hasOutput = this.addDelta(state, delta) || hasOutput;
    }
    return hasOutput;
  }

  /** Tells whether there was anything new in it. */
  private addDelta(state: StreamedChoice, delta: any): boolean {
    let added = '';
    for (const part of contentParts(delta?.content)) {
      if (part.type === 'text') state.text += part.content;
      if (part.type === 'reasoning') state.reasoning += part.content;
      if (part.type === 'text' || part.type === 'reasoning') added += part.content;
    }
    const reasoning = text(delta?.reasoning_content) ?? text(delta?.reasoning) ?? '';
    state.reasoning += reasoning;
    added += reasoning + (text(delta?.refusal) ?? text(delta?.audio?.data) ?? '');
    const calls: any[] = delta?.tool_calls ?? delta?.toolCalls ?? [];
    for (const call of calls) {
      const tool = toolOf(state.tools, call);
      tool.id ??= text(call?.id);
      tool.name ??= text(call?.function?.name);
      const args = call?.function?.arguments;
      const more = typeof args === 'string' ? args : args ? JSON.stringify(args) : '';
      tool.arguments += more;
      added += (text(call?.function?.name) ?? '') + more;
    }
    return added !== '';
  }

  finish(invocation: Inference): void {
    setResponse(invocation, this.response);
    const choices = [...this.choices].sort(([a], [b]) => a - b).map(([, choice]) => choice);
    setFinishReasons(
      invocation,
      choices.map((choice) => choice.finish)
    );
    invocation.addOutputMessages(
      choices.map((choice) => {
        const parts: MessagePart[] = [];
        if (choice.reasoning) parts.push({ type: 'reasoning', content: choice.reasoning });
        if (choice.text) parts.push({ type: 'text', content: choice.text });
        for (const tool of choice.tools.values()) {
          parts.push(toolCall(tool.name, tool.arguments, tool.id));
        }
        return outputMessage(parts, choice.finish);
      })
    );
  }
}

export type FindServer = (call: Call) => ReturnType<typeof server>;

export interface ChatOptions {
  server?: FindServer;
  operation?: string;
  model?: (call: Call) => string | undefined;
  streaming?: boolean;
  /** For a provider with a shape of its own: turn its parts into OpenAI's. */
  request?: (params: any, call: Call) => any;
  response?: (response: any) => any;
  chunk?: (chunk: any) => any;
}

/** Start recording a chat request in OpenAI's shape. */
export function startChat(call: Call, providerName: string, options: ChatOptions = {}): Inference {
  const params = options.request ? options.request(call.params, call) : call.params;
  const invocation = call.handler.startInference({
    providerName,
    operationName: options.operation,
    requestModel: options.model ? options.model(call) : text(params.model),
    requestOptions: { ...requestOptions(params), ...(options.streaming && { stream: true }) },
    inputMessages: inputMessages(params.messages ?? params.prompt),
    systemInstructions: params.system ? contentParts(params.system) : undefined,
    ...(options.server ?? clientServer)(call),
  });
  setTools(invocation, params.tools);
  const format = text((params.response_format ?? params.responseFormat)?.type);
  if (format) {
    const type = /^json_(object|schema)$/.test(format) ? 'json' : format;
    invocation.setAttribute(ATTR_GEN_AI_OUTPUT_TYPE, type);
  }
  const tier = text(params.service_tier);
  if (tier) invocation.setAttribute(GEN_AI_REQUEST_SERVICE_TIER, tier);
  return invocation;
}

/** A patch for a chat method in OpenAI's shape. */
export function chatPatch(
  on: Patch['on'],
  method: string | string[],
  provider: string,
  options: ChatOptions = {}
): Patch<Inference> {
  const { response: toResponse, chunk: toChunk } = options;
  return {
    on,
    method,
    start: (call) => startChat(call, provider, options),
    finish: (invocation, response) =>
      readResponse(invocation, toResponse ? toResponse(response) : response),
    stream() {
      const stream = new ChatStream();
      return {
        add: (chunk) => stream.add(toChunk ? toChunk(chunk) : chunk),
        finish: (invocation) => stream.finish(invocation),
      };
    },
  };
}

const encodingFormats = (value: unknown): string[] | undefined =>
  value == null ? undefined : [value].flat().map(String);

/** A patch for an embeddings method in OpenAI's shape. */
export function embeddingsPatch(
  on: Patch['on'],
  method: string,
  provider: string,
  options: Pick<ChatOptions, 'server' | 'request' | 'response'> = {}
): Patch<Embedding> {
  return {
    on,
    method,
    start(call) {
      const params = options.request ? options.request(call.params, call) : call.params;
      return call.handler.startEmbedding({
        providerName: provider,
        requestModel: text(params.model),
        dimensionCount: number(params.dimensions ?? params.outputDimension),
        encodingFormats: encodingFormats(params.encoding_format ?? params.embeddingTypes),
        ...(options.server ?? clientServer)(call),
      });
    },
    finish(invocation, answer) {
      const response = options.response ? options.response(answer) : answer;
      const usage = response?.usage;
      const tokens = number(usage?.prompt_tokens ?? usage?.promptTokens ?? usage?.total_tokens);
      if (tokens !== undefined) invocation.setUsage(tokens);
      if (text(response?.model)) invocation.setResponseModel(response.model);
    },
  };
}

/** A patch for an agent the provider hosts, called like a model. */
export function remoteAgentPatch(
  on: Patch['on'],
  method: string | string[],
  provider: string,
  agentId: (params: any) => unknown,
  options: ChatOptions = {}
): Patch<RemoteAgent> {
  return {
    on,
    method,
    start(call) {
      const id = text(agentId(call.params));
      return call.handler.startRemoteAgent({
        providerName: provider,
        agentId: id,
        requestModel: text(call.params.model),
        requestOptions: requestOptions(call.params),
        inputMessages: inputMessages(call.params.messages),
        attributes: defined({ [ATTR_GEN_AI_AGENT_ID]: id }),
        ...(options.server ?? clientServer)(call),
      });
    },
    // A remote agent answers in the same shape as a model, minus a few of its details.
    finish: (invocation, response) => readResponse(asInference(invocation), response),
    stream: () => {
      const stream = new ChatStream();
      return {
        add: (chunk) => stream.add(chunk),
        finish: (invocation) => stream.finish(asInference(invocation)),
      };
    },
  };
}

/** Leaves out what a remote agent has no method for. */
export function asInference(agent: RemoteAgent): Inference {
  return new Proxy(agent, {
    get(target, name) {
      const value = Reflect.get(target, name);
      if (value === undefined && String(name).startsWith('setResponse')) return () => agent;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as unknown as Inference;
}
