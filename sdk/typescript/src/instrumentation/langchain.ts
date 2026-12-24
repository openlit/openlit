/**
 * LangChain and LangGraph: chains, graphs, agents, and the models, tools and
 * retrievers they use.
 *
 * The methods are patched rather than callbacks added, because a callback cannot make
 * its span the current one, and what a tool does would start a trace of its own.
 */
import { context, createContextKey } from '@opentelemetry/api';
import {
  ChatStream,
  finishReason,
  inputMessages,
  messageParts,
  number,
  outputMessage,
  requestOptions,
  readResponse,
  setTools,
  text,
  type Agent,
  type Inference,
  type Tool,
} from '../chat';
import { setOutput as record, startWorkflow as workflowSpan } from '../agents';
import { defineIntegration, type Call, type LibraryModule, type Patch } from '../integration';
import { setDocuments, startRetrieval } from '../memory';
import type { Operation } from '../operation';
import { ATTR_GEN_AI_CONVERSATION_ID } from '../semconv';

/** Set in everything a chain or graph does, so that only the outermost one counts. */
const IN_CHAIN = createContextKey('openlit.langchain');

const PROVIDERS: Record<string, string> = {
  amazon_bedrock: 'aws.bedrock',
  bedrock: 'aws.bedrock',
  bedrock_converse: 'aws.bedrock',
  azure: 'azure.ai.inference',
  azure_openai: 'azure.ai.openai',
  google_generativeai: 'gcp.gemini',
  google_genai: 'gcp.gemini',
  google_vertexai: 'gcp.vertex_ai',
  vertexai: 'gcp.vertex_ai',
  mistralai: 'mistral',
  mistral_ai: 'mistral',
  xai: 'x_ai',
};
const ROLES: Record<string, string> = {
  human: 'user',
  ai: 'assistant',
  AIMessageChunk: 'assistant',
};
/** Content blocks that repeat what a message has in `tool_calls`. */
const TOOL_BLOCKS = new Set([
  'tool_use',
  'tool_call',
  'tool_call_chunk',
  'input_json_delta',
  'function_call',
]);

/** Put a message in OpenAI's shape. The app can give its own as an object or a pair. */
function toMessage(message: any): any {
  if (Array.isArray(message)) return { role: ROLES[message[0]] ?? message[0], content: message[1] };
  const type = text(message?.type) ?? text(message?.role) ?? 'user';
  const calls: any[] = message?.tool_calls ?? [];
  return {
    role: ROLES[type] ?? type,
    content: content(message?.content),
    reasoning: message?.additional_kwargs?.reasoning_content,
    tool_call_id: message?.tool_call_id,
    tool_calls: calls.map(({ id, name, args }) => ({ id, function: { name, arguments: args } })),
  };
}

function content(blocks: unknown): unknown {
  if (!Array.isArray(blocks)) return blocks;
  return blocks
    .filter((block) => !TOOL_BLOCKS.has(block?.type))
    .map((block) => (block?.type === 'reasoning' ? { thinking: block.reasoning ?? '' } : block));
}

function toUsage(usage: any): any {
  if (!usage) return undefined;
  const { input_token_details: input, output_token_details: output } = usage;
  return {
    prompt_tokens: usage.input_tokens,
    completion_tokens: usage.output_tokens,
    prompt_tokens_details: { cached_tokens: input?.cache_read },
    cache_created_input_tokens: input?.cache_creation,
    completion_tokens_details: { reasoning_tokens: output?.reasoning },
  };
}

const stopReason = (metadata: any) =>
  finishReason(metadata?.finish_reason ?? metadata?.stop_reason ?? metadata?.done_reason);

/** Put what a model answered in OpenAI's shape. Models without chat give text only. */
function toResponse(generations: any[]): any {
  const message = generations[0]?.message;
  const metadata = message?.response_metadata;
  const id = text(message?.id);
  return {
    // LangChain makes up an id when the provider has none.
    id: id?.startsWith('run-') ? undefined : id,
    model: metadata?.model_name ?? metadata?.model,
    usage: toUsage(message?.usage_metadata),
    choices: generations.map((generation) => ({
      message: generation.message ? toMessage(generation.message) : { content: generation.text },
      finish_reason: stopReason(generation.message?.response_metadata ?? generation.generationInfo),
    })),
  };
}

/** Reads the pieces of a streamed answer. Their token counts add up. */
class MessageStream {
  private readonly stream = new ChatStream();
  private usage?: any;

  add(chunk: any): boolean {
    const { usage } = this;
    const more = toUsage(chunk?.usage_metadata);
    if (more) this.usage = usage ? sum(usage, more) : more;
    const metadata = chunk?.response_metadata;
    const calls: any[] = chunk?.tool_call_chunks ?? [];
    const id = text(chunk?.id);
    return this.stream.add({
      id: id?.startsWith('run-') ? undefined : id,
      model: metadata?.model_name ?? metadata?.model,
      usage: this.usage,
      choices: [
        {
          delta: {
            content: typeof chunk === 'string' ? chunk : content(chunk?.content),
            reasoning: chunk?.additional_kwargs?.reasoning_content,
            tool_calls: calls.map(({ index, id, name, args }) => ({
              index,
              id,
              function: { name, arguments: args },
            })),
          },
          finish_reason: stopReason(metadata),
        },
      ],
    });
  }

  finish(invocation: Inference): void {
    this.stream.finish(invocation);
  }
}

function sum(a: any, b: any): any {
  if (typeof a === 'object' && a) {
    const keys = Object.keys({ ...a, ...b });
    return Object.fromEntries(keys.map((key) => [key, sum(a[key], b?.[key])]));
  }
  return a === undefined ? b : a + (b ?? 0);
}

/** Models. Whatever their provider, they are called through one of two base classes. */
function modelPatches(on: string, operation: 'chat' | 'text_completion'): Patch<Inference>[] {
  const start = (call: Call, messages: unknown, options: any, config: any, stream = false) => {
    const { instance: model } = call;
    const params = model.invocationParams?.(options) ?? {};
    const known = model.getLsParams?.(options) ?? {};
    const provider = (text(known.ls_provider) ?? model._llmType?.() ?? 'unknown').toLowerCase();
    const chosen = known.ls_model_name ?? params.model ?? model.model ?? model.modelName;
    const invocation = call.handler.startInference({
      providerName: PROVIDERS[provider] ?? provider,
      operationName: operation,
      requestModel: text(chosen)?.replace(/^models\//, ''),
      requestOptions: requestOptions({
        temperature: known.ls_temperature,
        max_tokens: known.ls_max_tokens,
        ...params,
        stop: params.stop ?? known.ls_stop,
        stream,
      }),
      inputMessages: inputMessages(messages),
    });
    setTools(invocation, params.tools);
    const id = conversationId(config);
    if (id) invocation.setAttribute(ATTR_GEN_AI_CONVERSATION_ID, id);
    return invocation;
  };
  const read = (input: any): unknown => {
    if (typeof input === 'string') return input;
    const messages = input?.toChatMessages?.() ?? input;
    return Array.isArray(messages) ? messages.map(toMessage) : undefined;
  };
  return [
    {
      on,
      method: '_generateUncached',
      start: ({ args: [prompts, options, config], ...call }) =>
        start(
          { ...call, args: [] },
          prompts.flat().map((prompt: any) => {
            return typeof prompt === 'string'
              ? { role: 'user', content: prompt }
              : toMessage(prompt);
          }),
          options,
          config
        ),
      finish: (invocation, { generations }) =>
        readResponse(invocation, toResponse(generations.flat())),
    },
    {
      on,
      method: '_streamIterator',
      start: (call) => start(call, read(call.args[0]), call.args[1] ?? {}, call.args[1], true),
      stream: () => new MessageStream(),
    },
  ];
}

/** LangGraph ends a step this way to wait for a person or to go elsewhere. */
const isPause = (error: any) => error?.is_bubble_up === true;

const tools: Patch<Tool> = {
  on: 'StructuredTool.prototype',
  method: 'call',
  start({ handler, instance: tool, args: [input, config] }) {
    const isCall = input?.type === 'tool_call';
    return handler.startTool({
      toolName: tool.name,
      toolDescription: text(tool.description),
      toolType: 'function',
      toolCallId: text(isCall ? input.id : config?.toolCall?.id),
      toolArguments: isCall ? input.args : input,
    });
  },
  finish(invocation, result) {
    invocation.setResult(typeof result?.type === 'string' ? result.content : result);
    if (result?.status === 'error') invocation.fail({ errorType: '_OTHER' });
  },
  isExpected: isPause,
};

const retrievers: Patch<Operation> = {
  on: 'BaseRetriever.prototype',
  method: 'invoke',
  start(call) {
    const { instance: retriever } = call;
    return startRetrieval(call, {
      provider: 'langchain',
      source: retriever.name ?? retriever.constructor.name,
      query: call.args[0],
      topK: number(retriever.k),
      inProcess: true,
    });
  },
  finish(invocation, documents) {
    setDocuments(
      invocation,
      documents.map(({ id, metadata }: any) => ({
        id: text(id),
        score: number(metadata?.score ?? metadata?.relevance_score),
      }))
    );
  },
};

function conversationId(config: any): string | undefined {
  const { configurable, metadata } = config ?? {};
  const id =
    configurable?.thread_id ??
    metadata?.thread_id ??
    metadata?.session_id ??
    metadata?.conversation_id;
  return id == null ? undefined : String(id);
}

/** The messages in an input or a state, or whatever else there is as text. */
function readState(state: any): any[] {
  if (state == null) return [];
  if (Array.isArray(state.messages)) return state.messages.map(toMessage);
  if (state.content !== undefined) return [toMessage(state)];
  const input = text(state?.input) ?? text(state?.question);
  return [{ role: 'user', content: input ?? asText(state) }];
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
}

/** Start the span of a chain or a graph that is not a part of another. */
function startWorkflow(call: Call, name: unknown): Operation | undefined {
  if (context.active().getValue(IN_CHAIN)) return undefined;
  const [input, config] = call.args;
  const workflow = text(config?.metadata?.workflow_name) ?? text(name);
  return workflowSpan(call, {
    name: workflow,
    conversationId: conversationId(config),
    input: inputMessages(readState(input)),
    parentContext: context.active().setValue(IN_CHAIN, true),
  });
}

function setOutput(invocation: Operation | Agent, output: unknown): void {
  const last = readState(output).at(-1);
  if (!last) return;
  record(invocation, outputMessage(messageParts(last)));
}

const chains: Patch<Operation>[] = [
  {
    on: 'RunnableSequence.prototype',
    method: 'invoke',
    start: (call) => startWorkflow(call, call.instance.name),
    finish: setOutput,
  },
  {
    on: 'RunnableSequence.prototype',
    method: '_streamIterator',
    start: (call) => startWorkflow(call, call.instance.name),
    stream() {
      let output = '';
      return {
        add(chunk) {
          const piece = chunk?.content ?? chunk;
          if (typeof piece === 'string') output += piece;
        },
        finish: (invocation) => output && setOutput(invocation, output),
      };
    },
  },
];

/** Tell whether a graph is an agent, and what its app calls it. */
function agentOf(graph: any, config: any): { name?: string } | undefined {
  // `createAgent` marks its graphs. What a call is given can come from an outer one.
  const { metadata } = graph.config ?? {};
  const name = text(graph.name) === 'LangGraph' ? undefined : text(graph.name);
  if (metadata?.ls_integration === 'langchain_create_agent') {
    return { name: text(metadata.lc_agent_name) ?? name };
  }
  // The one that LangGraph has built in says nothing.
  const isReact = graph.nodes?.tools && graph.nodes.agent?.bound?.func?.name === 'callModel';
  if (isReact) return { name };
  const given = text(metadata?.agent_name ?? config?.metadata?.agent_name);
  if (given && !context.active().getValue(IN_CHAIN)) return { name: given };
  return name && /agent/i.test(name) ? { name } : undefined;
}

/** Everything a graph can be started with ends up in this one method. */
const graphs: Patch<Agent | Operation> = {
  on: 'Pregel.prototype',
  method: '_streamIterator',
  start(call) {
    const { instance: graph } = call;
    const [input, config] = call.args;
    const agent = agentOf(graph, config);
    if (!agent) return startWorkflow(call, graph.name === 'LangGraph' ? undefined : graph.name);
    return call.handler.startLocalAgent({
      agentName: agent.name,
      agentDescription: text(graph.description),
      conversationId: conversationId(config),
      inputMessages: inputMessages(readState(input)),
      parentContext: context.active().setValue(IN_CHAIN, true),
    });
  },
  stream() {
    let output: any;
    return {
      // By mode: a state, an update from each step, or either next to its mode.
      add(chunk) {
        const value = Array.isArray(chunk) ? chunk.at(-1) : chunk;
        const updates = value && typeof value === 'object' ? Object.values<any>(value) : [];
        output = [value, ...updates].find((state) => state?.messages) ?? output ?? value;
      },
      finish: (invocation) => setOutput(invocation, output),
    };
  },
  isExpected: isPause,
};

/** A file of a package, in the two formats that it comes in. */
const file = (name: string, path: string, patches: Patch[]): LibraryModule => ({
  name,
  files: ['cjs', 'js'].map((format) => `dist/${path}.${format}`),
  patches,
});

export default defineIntegration('langchain', [
  file(
    '@langchain/core',
    'language_models/chat_models',
    modelPatches('BaseChatModel.prototype', 'chat')
  ),
  file(
    '@langchain/core',
    'language_models/llms',
    modelPatches('BaseLLM.prototype', 'text_completion')
  ),
  file('@langchain/core', 'tools/index', [tools]),
  file('@langchain/core', 'retrievers/index', [retrievers]),
  file('@langchain/core', 'runnables/base', chains),
  file('@langchain/langgraph', 'pregel/index', [graphs]),
]);
