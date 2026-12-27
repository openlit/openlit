/** Google's Interactions API, which keeps a conversation, or an agent's work, for you. */
import type { InputMessages, MessagePart } from '@opentelemetry/genai-util';
import {
  asInference,
  number,
  outputMessage,
  parseJson,
  requestOptions,
  setFinishReasons,
  setTools,
  text,
  toolCall,
  toolDefinitions,
  type Inference,
  type RemoteAgent,
} from './chat';
import { finishFetch, startFetch } from './fetch';
import type { Call, Patch, StreamReader } from './integration';
import { defined, type Operation } from './operation';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_OUTPUT_TYPE,
  GEN_AI_REQUEST_PREVIOUS_RESPONSE_ID,
} from './semconv';

const FINISH_REASONS: Record<string, string> = {
  budget_exceeded: 'length',
  cancelled: 'interrupted',
  completed: 'stop',
  failed: 'error',
  incomplete: 'length',
  requires_action: 'tool_call',
};
const finishOf = (status: unknown) => FINISH_REASONS[String(status)];

/** What Google runs itself is a pair of steps: `google_search_call` and its `_result`. */
const SERVER_TOOL =
  /^(code_execution|file_search|google_maps|google_search|mcp_server_tool|processing|retrieval|url_context)_(call|result)$/;

function content(item: any): MessagePart[] {
  if (typeof item === 'string') return [{ type: 'text', content: item }];
  if (typeof item?.text === 'string') return [{ type: 'text', content: item.text }];
  if (!['audio', 'document', 'image', 'video'].includes(item?.type)) return [];
  const { type: modality, uri } = item;
  const mime_type = text(item.mime_type);
  if (uri) return [defined({ type: 'uri', mime_type, modality, uri: String(uri) })];
  const data = text(item.data);
  return [defined({ type: 'blob', mime_type, modality, content: data }) as unknown as MessagePart];
}

function step(item: any): MessagePart[] {
  const type = String(item?.type);
  if (type === 'function_call') return [toolCall(item.name, item.arguments, item.id)];
  if (type === 'function_result') {
    const id = text(item.call_id);
    return [defined({ type: 'tool_call_response', id, response: item.result ?? null })];
  }
  const [, tool, kind] = SERVER_TOOL.exec(type) ?? [];
  if (tool) {
    const { id, call_id, type: _, name, ...rest } = item;
    const payload = { ...rest, type: tool === 'mcp_server_tool' ? 'mcp' : tool };
    const part =
      kind === 'call'
        ? { type: 'server_tool_call', id, name: name ?? payload.type, server_tool_call: payload }
        : { type: 'server_tool_call_response', id: call_id, server_tool_call_response: payload };
    return [defined(part) as unknown as MessagePart];
  }
  if (type === 'user_input' || type === 'model_output')
    return (item.content ?? []).flatMap(content);
  return content(item);
}

function inputMessages(input: unknown): InputMessages {
  const items = input == null ? [] : [input].flat();
  const parts = items.flatMap((item) => (typeof item === 'string' ? content(item) : step(item)));
  return parts.length ? [{ role: 'user', parts }] : [];
}

function outputParts(interaction: any): MessagePart[] {
  const steps: any[] = interaction?.steps ?? [];
  const parts = steps
    .filter(({ type }) => type !== 'user_input' && type !== 'function_result')
    .flatMap(step);
  const said = text(interaction?.output_text);
  if (said && !parts.some(({ type }) => type === 'text')) {
    parts.push({ type: 'text', content: said });
  }
  return parts;
}

const messageOf = (parts: MessagePart[]) => (parts.length ? [outputMessage(parts)] : []);

/** Puts an interaction back together from the events of a stream. */
class InteractionReader {
  interaction: any;
  readonly usages: any[] = [];
  private readonly done: MessagePart[] = [];
  private steps = new Map<number, any>();

  add(event: any): boolean {
    const { event_type: type, index } = event ?? {};
    if (type === 'step.start') this.steps.set(index, { ...event.step });
    if (type === 'step.delta') this.addDelta(index, event.delta);
    // A long interaction can go on in another request, which counts its steps anew.
    if (type === 'interaction.created') this.closeSteps();
    if (type === 'interaction.completed') {
      this.interaction = event.interaction;
      if (event.interaction?.usage) this.usages.push(event.interaction.usage);
      if (!this.steps.size) this.done.push(...outputParts(event.interaction));
      this.closeSteps();
    }
    const { text, arguments: args, data, content } = event?.delta ?? {};
    return Boolean(text || args || data || content || (type === 'step.start' && event.step?.name));
  }

  private addDelta(index: number, delta: any): void {
    // The start of a step is missing when a stream picks up in the middle.
    const state = this.steps.get(index) ?? { type: delta?.arguments ? 'function_call' : undefined };
    this.steps.set(index, state);
    if (typeof delta?.text === 'string' && (state.type ?? 'model_output') === 'model_output') {
      state.type = 'model_output';
      const last = state.content?.at(-1);
      const said = typeof last?.text === 'string' ? state.content.slice(0, -1) : state.content;
      state.content = [...(said ?? []), { text: (last?.text ?? '') + delta.text }];
    }
    if (typeof delta?.arguments === 'string') state.json = (state.json ?? '') + delta.arguments;
    else if (delta?.arguments) state.arguments = { ...state.arguments, ...delta.arguments };
    if (delta?.result != null) state.result = delta.result;
  }

  private closeSteps(): void {
    const steps = [...this.steps.values()].map(({ json, ...rest }) =>
      json ? { ...rest, arguments: parseJson(json) } : rest
    );
    this.done.push(...outputParts({ steps }));
    this.steps = new Map();
  }

  parts(): MessagePart[] {
    this.closeSteps();
    return this.done;
  }
}

function record(target: Inference, interaction: any, parts: MessagePart[], usages: any[]): void {
  if (text(interaction?.id)) target.setResponseId(interaction.id);
  if (text(interaction?.model)) target.setResponseModel(interaction.model);
  setFinishReasons(target, [finishOf(interaction?.status)]);
  const total = (...keys: string[]) => {
    const counts = usages.flatMap((usage) => keys.map((key) => number(usage?.[key])));
    const known = counts.filter((count) => count !== undefined);
    return known.length ? known.reduce((sum, count) => sum + count, 0) : undefined;
  };
  target.setUsage({
    inputTokenCount: total('total_input_tokens'),
    // Google counts thinking apart, and bills it as output.
    outputTokenCount: total('total_output_tokens', 'total_thought_tokens'),
    cacheReadTokenCount: total('total_cached_tokens'),
    reasoningTokenCount: total('total_thought_tokens'),
  });
  target.addOutputMessages(messageOf(parts));
}

type Client = (call: Call) => {
  provider: string;
  server: { serverAddress?: string; serverPort?: number };
};

function outputType({ response_format: format, response_mime_type: mime }: any) {
  if (Array.isArray(format)) return undefined;
  const type = String(format?.mime_type ?? mime ?? format?.type ?? '');
  if (/json|^(object|array|string|number|integer|boolean|null)$/.test(type)) return 'json';
  if (/^text/.test(type)) return 'text';
  if (/^image/.test(type)) return 'image';
  return /^audio/.test(type) ? 'speech' : undefined;
}

export function interactionPatches(on: Patch['on'], client: Client): Patch[] {
  const create: Patch<Inference | RemoteAgent> = {
    on,
    method: 'create',
    start(call) {
      const { params } = call;
      const { provider, server } = client(call);
      const agent = text(params.agent);
      const settings = params.generation_config ?? {};
      const options = {
        providerName: provider,
        requestModel: text(params.model),
        requestOptions: {
          ...requestOptions({ ...settings, max_tokens: settings.max_output_tokens }),
          ...(params.stream && { stream: true }),
        },
        inputMessages: inputMessages(params.input),
        systemInstructions: params.system_instruction && content(params.system_instruction),
        attributes: defined({
          [GEN_AI_REQUEST_PREVIOUS_RESPONSE_ID]: text(params.previous_interaction_id),
          [ATTR_GEN_AI_OUTPUT_TYPE]: outputType(params),
          [ATTR_GEN_AI_AGENT_NAME]: agent,
        }),
        ...server,
      };
      const invocation = agent
        ? call.handler.startRemoteAgent({ ...options, agentName: agent })
        : call.handler.startInference(options);
      setTools(invocation as Inference, params.tools);
      return invocation;
    },
    finish: (invocation, interaction) =>
      record(asInference(invocation as RemoteAgent), interaction, outputParts(interaction), [
        interaction?.usage,
      ]),
    stream() {
      const reader = new InteractionReader();
      return {
        add: (event) => reader.add(event),
        finish: (invocation) =>
          record(
            asInference(invocation as RemoteAgent),
            reader.interaction,
            reader.parts(),
            reader.usages
          ),
      };
    },
  };

  const finish = (invocation: Operation, interaction: any, parts: MessagePart[]) => {
    const reason = finishOf(interaction?.status);
    const status = text(interaction?.status);
    finishFetch(invocation, {
      model: text(interaction?.model),
      status: status === 'budget_exceeded' ? 'incomplete' : status,
      finishReasons: reason ? [reason] : undefined,
      output: messageOf(parts),
      system: interaction?.system_instruction ? content(interaction.system_instruction) : undefined,
      tools: toolDefinitions(interaction?.tools),
    });
  };
  const get: Patch<Operation> = {
    on,
    method: 'get',
    start(call) {
      const { provider, server } = client(call);
      const [id, params] = call.args;
      const streaming = params?.stream === true;
      const cursor = streaming ? params.last_event_id : undefined;
      return startFetch(call, { provider, id, streaming, cursor, server });
    },
    finish: (invocation, interaction) => finish(invocation, interaction, outputParts(interaction)),
    stream(): StreamReader<Operation> {
      const reader = new InteractionReader();
      return {
        add: (event) => reader.add(event),
        finish: (invocation) => finish(invocation, reader.interaction, reader.parts()),
      };
    },
  };
  return [create, get];
}
