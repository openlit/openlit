/** Letta: messages sent to its agents, and their memory. */
import type { MessagePart } from '@opentelemetry/genai-util';
import {
  clientServer,
  contentParts,
  inputMessages,
  number,
  outputMessage,
  text,
  toolCall,
  type RemoteAgent,
} from '../chat';
import { serverAttributes } from '../database';
import { defineIntegration, type Call, type Patch, type StreamReader } from '../integration';
import { memoryPatch, type MemoryOperation, type MemoryRecord } from '../memory';
import { defined } from '../operation';
import {
  ATTR_GEN_AI_AGENT_ID,
  ATTR_GEN_AI_PROVIDER_NAME,
  GEN_AI_MEMORY_RECORD_COUNT,
  GEN_AI_MEMORY_RECORD_ID,
  GEN_AI_MEMORY_STORE_ID,
} from '../semconv';

const PROVIDER = 'letta';
const FINISH_REASONS: Record<string, string> = {
  end_turn: 'stop',
  max_tokens_exceeded: 'length',
  cancelled: 'interrupted',
};

interface Piece {
  kind: string;
  text: string;
  name?: string;
  callId?: string;
}

/** Reads an agent's messages, whether they come together or as a stream. */
class Reply implements StreamReader<RemoteAgent> {
  usage?: any;
  stopReason?: string;
  private error?: any;
  private readonly pieces = new Map<string, Piece>();

  add(chunk: any): void {
    const kind: string = chunk?.message_type;
    if (kind === 'usage_statistics') this.usage = chunk;
    else if (kind === 'stop_reason') this.stopReason = text(chunk.stop_reason);
    else if (kind === 'error_message') this.error = chunk;
    else this.addMessage(kind, chunk);
  }

  private addMessage(kind: string, chunk: any): void {
    // Pieces of one message share its id.
    const key = `${kind} ${chunk?.id}`;
    const piece: Piece = this.pieces.get(key) ?? { kind, text: '' };
    this.pieces.set(key, piece);
    if (kind === 'assistant_message') {
      for (const part of contentParts(chunk.content)) {
        if (part.type === 'text') piece.text += part.content;
      }
    } else if (kind === 'reasoning_message') {
      piece.text += chunk.reasoning ?? '';
    } else if (kind === 'tool_call_message' || kind === 'approval_request_message') {
      const call = chunk.tool_call;
      piece.name ??= text(call?.name);
      piece.callId ??= text(call?.tool_call_id);
      piece.text += call?.arguments ?? '';
    } else if (kind === 'tool_return_message') {
      piece.callId = text(chunk.tool_call_id);
      piece.text += chunk.tool_return ?? '';
    }
  }

  finish(invocation: RemoteAgent): void {
    const { usage, stopReason, error } = this;
    invocation.setUsage(
      defined({
        inputTokenCount: number(usage?.prompt_tokens),
        outputTokenCount: number(usage?.completion_tokens),
        cacheReadTokenCount: number(usage?.cached_input_tokens),
        cacheWriteTokenCount: number(usage?.cache_write_tokens),
      })
    );
    const reason = stopReason && (FINISH_REASONS[stopReason] ?? stopReason);
    if (reason) invocation.setFinishReasons([reason]);
    // One answer, with everything the agent did on the way to it.
    const parts = [...this.pieces.values()].flatMap((piece) => toPart(piece) ?? []);
    if (parts.length) invocation.addOutputMessages([outputMessage(parts, reason)]);
    // A stream reports a failed run in its last message.
    if (error) invocation.fail({ errorType: text(error.error_type) ?? '_OTHER' });
  }
}

function toPart({ kind, text: content, name, callId }: Piece): MessagePart | undefined {
  if (kind === 'assistant_message') return { type: 'text', content };
  if (kind === 'reasoning_message') return { type: 'reasoning', content };
  if (kind === 'tool_call_message' || kind === 'approval_request_message') {
    return toolCall(name, content, callId);
  }
  if (kind !== 'tool_return_message') return undefined;
  return defined({ type: 'tool_call_response', id: callId, response: content });
}

/** `target` is what the first argument names. */
function startAgent(call: Call, target: 'agent' | 'conversation'): RemoteAgent {
  const [id, body] = call.args;
  // In place of a conversation Letta takes "default", or an agent's id.
  const isAgent = target === 'agent' || String(id).startsWith('agent-');
  const { input, messages, override_model: model } = body ?? {};
  return call.handler.startRemoteAgent({
    providerName: PROVIDER,
    agentId: isAgent ? text(id) : text(body?.agent_id),
    conversationId: isAgent || id === 'default' ? undefined : text(id),
    requestModel: text(model),
    inputMessages: [
      ...(Array.isArray(input)
        ? [{ role: 'user', parts: contentParts(input) }]
        : inputMessages(input)),
      ...inputMessages(messages),
    ],
    ...clientServer(call),
  });
}

function agentPatches(on: string, target: 'agent' | 'conversation'): Patch[] {
  return [
    {
      on,
      method: ['create', 'stream'],
      start: (call) => startAgent(call, target),
      finish(invocation, response) {
        const reply = new Reply();
        for (const message of response?.messages ?? []) reply.add(message);
        reply.usage = response?.usage;
        reply.stopReason = text(response?.stop_reason?.stop_reason);
        reply.finish(invocation);
      },
      stream: () => new Reply(),
    },
    // Starts a run in the background, and answers before it finishes.
    { on, method: 'createAsync', start: (call) => startAgent(call, target) },
  ];
}

function passages(response: any): MemoryRecord[] {
  return [response?.results ?? response].flat().map((item) => {
    const passage = item?.passage ?? item;
    return {
      id: passage?.id,
      content: passage?.text ?? passage?.content,
      score: number(item?.score),
      metadata: passage?.metadata ?? undefined,
    };
  });
}

interface Memory {
  on: string;
  method: string;
  operation: MemoryOperation;
  /** What the first argument names, and the ids in the options. */
  first?: string;
  query?: (call: Call) => unknown;
  read?: typeof passages;
}

const memory = ({ on, method, operation, first, query, read }: Memory) =>
  memoryPatch(
    `Letta.${on}.prototype`,
    method,
    operation,
    ({ instance, args }) => {
      const options = args.find((arg) => typeof arg === 'object' && !Array.isArray(arg));
      const batch = [args[1]?.passages ?? args[1]].flat();
      return {
        [ATTR_GEN_AI_PROVIDER_NAME]: PROVIDER,
        [ATTR_GEN_AI_AGENT_ID]: text(options?.agent_id),
        [GEN_AI_MEMORY_STORE_ID]: text(options?.archive_id),
        [GEN_AI_MEMORY_RECORD_COUNT]: first === GEN_AI_MEMORY_RECORD_ID ? 1 : batch.length,
        ...(first && { [first]: text(args[0]) }),
        ...serverAttributes(instance._client?.baseURL),
        query: text(query?.({ args } as Call)),
      };
    },
    read
  );

const [AGENT, STORE, RECORD] = [
  ATTR_GEN_AI_AGENT_ID,
  GEN_AI_MEMORY_STORE_ID,
  GEN_AI_MEMORY_RECORD_ID,
];
const MEMORY: Memory[] = [
  {
    on: 'Agents.Passages',
    method: 'search',
    operation: 'search_memory',
    first: AGENT,
    query: ({ args }) => args[1]?.query,
    read: passages,
  },
  {
    on: 'Passages',
    method: 'search',
    operation: 'search_memory',
    query: ({ args }) => args[0]?.query,
    read: passages,
  },
  {
    on: 'Agents.Passages',
    method: 'create',
    operation: 'create_memory',
    first: AGENT,
    read: passages,
  },
  {
    on: 'Archives.Passages',
    method: 'create',
    operation: 'create_memory',
    first: STORE,
    read: passages,
  },
  {
    on: 'Archives.Passages',
    method: 'createMany',
    operation: 'create_memory',
    first: STORE,
    read: passages,
  },
  { on: 'Agents.Passages', method: 'delete', operation: 'delete_memory', first: RECORD },
  { on: 'Archives.Passages', method: 'delete', operation: 'delete_memory', first: RECORD },
  { on: 'Agents.Blocks', method: 'update', operation: 'update_memory', first: RECORD },
];

export default defineIntegration('letta', [
  {
    name: '@letta-ai/letta-client',
    patches: [
      ...agentPatches('Letta.Agents.Messages.prototype', 'agent'),
      ...agentPatches('Letta.Conversations.Messages.prototype', 'conversation'),
      ...MEMORY.map(memory),
    ],
  },
]);
