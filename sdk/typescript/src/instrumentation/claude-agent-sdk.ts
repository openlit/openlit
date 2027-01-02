/**
 * Claude Agent SDK: `query()`.
 *
 * Claude Code runs in a process of its own, so nothing here sees its requests. What
 * it did is read from the messages it sends back: model responses, tool calls, and
 * the sub-agents that some of those calls start.
 *
 * Tokens and cost are on the agent only. Claude Code reports them for a whole turn.
 * What it puts on each response has a placeholder for the output tokens, and would
 * be counted twice.
 */
import type { MessagePart } from '@opentelemetry/genai-util';
import type { Context } from '@opentelemetry/api';
import { prompt, setAnswer, setConversation, setReportedCost, toolResponse } from '../agents';
import {
  contentParts,
  finishReason,
  number,
  outputMessage,
  setFinishReasons,
  text,
  toolResult,
  type Agent,
  type Inference,
  type Tool,
} from '../chat';
import { defineIntegration, type Call, type StreamReader } from '../integration';
import {
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
} from '../semconv';

/** The tool that starts a sub-agent, by its current and its former name. */
const SUBAGENT_TOOLS = ['Agent', 'Task'];
const REMEMBERED_SESSIONS = 1000;

/** What each session had spent so far, which the totals of the next run include. */
const totals = new Map<string, number>();

/** One agent, the main one or a sub-agent: its responses and tool calls. */
class Loop {
  private readonly tools = new Map<string, Tool>();
  private chat?: Inference;
  private last?: any;
  private endedId?: string;
  private parts: MessagePart[] = [];

  constructor(
    private readonly run: Run,
    readonly agent: Agent,
    request: unknown
  ) {
    this.beginChat(prompt(request)?.[0]?.parts ?? [], 'user');
  }

  /** Start timing a response. If none comes, the span is never ended. */
  private beginChat(parts: MessagePart[], role: string): void {
    this.chat = this.run.call.handler.startInference({
      providerName: 'anthropic',
      requestModel: this.run.model,
      parentContext: this.agent.getContext(),
      // What was added since the last response, not the whole history again.
      inputMessages: parts.length ? [{ role, parts }] : [],
    });
    this.last = undefined;
    this.parts = [];
  }

  private endChat(): void {
    const { chat, last } = this;
    if (!chat || !last) return;
    this.chat = this.last = undefined;
    const { message, error } = last;
    const reason = finishReason(message.stop_reason);
    setConversation(chat, this.run.sessionId);
    this.endedId = text(message.id);
    if (this.endedId) chat.setResponseId(this.endedId);
    setFinishReasons(chat, [reason]);
    // Claude Code words its own error messages as responses.
    if (text(message.model) && message.model !== '<synthetic>')
      chat.setResponseModel(message.model);
    if (this.parts.length) chat.addOutputMessages([outputMessage(this.parts, reason)]);
    if (error) chat.fail({ errorType: String(error) });
    else chat.stop();
  }

  /** Read a response. One with several blocks comes as several messages. */
  onResponse(event: any): void {
    const id = text(event.message?.id);
    const blocks: any[] = Array.isArray(event.message?.content) ? event.message.content : [];
    const calls = blocks.filter(({ type }) => type === 'tool_use');
    // The rest of a response that ended with its first tool call has nothing new.
    if (!id || id !== this.endedId) {
      if (this.last && id !== text(this.last.message.id)) this.endChat();
      if (!this.chat) this.beginChat([], 'user');
      this.last = event;
      this.parts.push(...contentParts(blocks));
      // Tools start now, and must not count towards the response's time.
      if (calls.length) this.endChat();
    }
    for (const call of calls) this.startTool(call);
  }

  private startTool({ id, name, input }: any): void {
    const tool = this.run.call.handler.startTool({
      toolName: String(name),
      toolCallId: text(id),
      toolType: 'function',
      toolArguments: input,
      parentContext: this.agent.getContext(),
      conversationId: this.run.sessionId,
    });
    this.tools.set(id, tool);
    if (SUBAGENT_TOOLS.includes(name)) this.run.startSubagent(id, input, tool.getContext());
  }

  /** End the tools whose results these are. */
  onToolResults(event: any): void {
    const content: any[] = Array.isArray(event.message?.content) ? event.message.content : [];
    const results = content.filter(({ type }) => type === 'tool_result');
    const parts: MessagePart[] = [];
    for (const result of results) {
      const id = result.tool_use_id;
      const tool = this.tools.get(id);
      if (!tool) continue;
      this.tools.delete(id);
      tool.setResult(toolResult(result.content));
      parts.push(toolResponse(id, result.content));
      // A sub-agent in the background only reports that it has started.
      if (event.tool_use_result?.status !== 'async_launched') {
        this.run.endSubagent(id, result.content);
      }
      if (result.is_error) tool.fail({ errorType: '_OTHER' });
      else tool.stop();
    }
    if (results.length && !this.tools.size) this.beginChat(parts, 'tool');
  }

  /** End what is still open, then the agent itself. */
  end(error?: string): void {
    this.endChat();
    for (const tool of this.tools.values()) tool.stop();
    this.tools.clear();
    setConversation(this.agent, this.run.sessionId);
    if (error) this.agent.fail({ errorType: error });
    else this.agent.stop();
  }
}

/** One `query()`. */
class Run implements StreamReader<Agent> {
  readonly model?: string;
  sessionId?: string;
  private readonly options: any;
  private readonly main: Loop;
  private readonly subagents = new Map<string, Loop>();
  private readonly usage: { input: number; output: number; read?: number; write?: number } = {
    input: 0,
    output: 0,
  };
  /** What was spent before this run. Undefined if that is not known. */
  private spent: number | undefined = 0;
  private cost = 0;
  private continues: boolean;
  private error?: string;

  constructor(
    readonly call: Call,
    agent: Agent
  ) {
    this.options = call.params.options ?? {};
    const { resume, forkSession, model } = this.options;
    this.model = text(model);
    // A fork is a new session, with an id of its own.
    this.sessionId = forkSession ? undefined : text(resume);
    if (text(resume)) this.spent = totals.get(resume);
    this.continues = this.options.continue === true;
    this.main = new Loop(this, agent, call.params.prompt);
  }

  add(event: any): void {
    if (event?.type === 'result' || event?.subtype === 'init') this.setSession(event.session_id);
    const parent = event?.parent_tool_use_id;
    const loop = parent ? this.subagents.get(parent) : this.main;
    if (event?.type === 'assistant') loop?.onResponse(event);
    else if (event?.type === 'user') loop?.onToolResults(event);
    else if (event?.type === 'result') this.readResult(event);
    else if (event?.subtype === 'task_notification' && event.tool_use_id) {
      this.endSubagent(event.tool_use_id, event.summary);
    }
  }

  private setSession(id: unknown): void {
    this.sessionId = text(id) ?? this.sessionId;
    if (!this.continues || !this.sessionId) return;
    this.continues = false;
    this.spent = totals.get(this.sessionId);
  }

  startSubagent(id: string, input: any, parentContext: Context): void {
    const name = text(input?.subagent_type);
    const definition = name ? this.options.agents?.[name] : undefined;
    const agent = this.call.handler.startLocalAgent({
      agentName: name,
      agentDescription: text(definition?.description),
      systemInstructions: definition?.prompt ? contentParts(definition.prompt) : undefined,
      inputMessages: prompt(input?.prompt),
      conversationId: this.sessionId,
      parentContext,
    });
    this.subagents.set(id, new Loop(this, agent, input?.prompt));
  }

  endSubagent(id: string, result: unknown): void {
    const loop = this.subagents.get(id);
    if (!loop) return;
    this.subagents.delete(id);
    const parts = contentParts(result);
    if (parts.length) loop.agent.addOutputMessages([outputMessage(parts)]);
    loop.end();
  }

  /** A streamed prompt can hold several turns, with a result for each. */
  private readResult(result: any): void {
    const { agent } = this.main;
    const { usage } = this;
    const count = (name: string) => number(result.usage?.[name]);
    const [read, write] = [count('cache_read_input_tokens'), count('cache_creation_input_tokens')];
    usage.input += (count('input_tokens') ?? 0) + (read ?? 0) + (write ?? 0);
    usage.output += count('output_tokens') ?? 0;
    agent.setUsage({ inputTokenCount: usage.input, outputTokenCount: usage.output });
    // The handler leaves these out for an agent that runs locally.
    if (read !== undefined) {
      usage.read = (usage.read ?? 0) + read;
      agent.setAttribute(ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, usage.read);
    }
    if (write !== undefined) {
      usage.write = (usage.write ?? 0) + write;
      agent.setAttribute(GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS, usage.write);
    }
    this.spend(number(result.total_cost_usd));
    const reason = finishReason(result.stop_reason);
    if (reason) agent.setFinishReasons([reason]);
    setAnswer(agent, result.structured_output ?? result.result);
    this.error = undefined;
    if (result.is_error) {
      // A failed API request is reported as "success" with a status.
      const kind = text(result.subtype);
      this.error = kind && kind !== 'success' ? kind : String(result.api_error_status ?? '_OTHER');
    }
  }

  /** Turn the session's running total into what this run spent. */
  private spend(total: number | undefined): void {
    if (!total) return;
    const { spent, sessionId } = this;
    this.spent = total;
    if (sessionId) {
      totals.delete(sessionId);
      totals.set(sessionId, total);
      if (totals.size > REMEMBERED_SESSIONS) totals.delete(totals.keys().next().value!);
    }
    if (spent === undefined) return;
    // Older versions start from zero when they resume a session.
    this.cost += total >= spent ? total - spent : total;
    setReportedCost(this.main.agent, this.cost);
  }

  finish(): void {
    for (const loop of [...this.subagents.values()].reverse()) loop.end();
    this.subagents.clear();
    this.main.end(this.error);
  }
}

/** Whether Claude Code was set up to export spans of its own. */
function recordsItself(options: any): boolean {
  const env = { ...process.env, ...options?.env };
  return (
    env.CLAUDE_CODE_ENABLE_TELEMETRY === '1' &&
    env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA === '1' &&
    (env.OTEL_TRACES_EXPORTER ?? 'none') !== 'none'
  );
}

const runs = new WeakMap<Agent, Run>();

export default defineIntegration('claude-agent-sdk', [
  {
    name: '@anthropic-ai/claude-agent-sdk',
    patches: [
      {
        on: '',
        method: 'query',
        start(call) {
          const { options, prompt: request } = call.params;
          if (recordsItself(options)) return undefined;
          const system = options?.systemPrompt?.append ?? options?.systemPrompt;
          const agent = call.handler.startLocalAgent({
            agentName: 'claude-agent-sdk',
            requestModel: text(options?.model),
            conversationId: options?.forkSession ? undefined : text(options?.resume),
            systemInstructions: text(system) ? contentParts(system) : undefined,
            inputMessages: prompt(request),
          });
          runs.set(agent, new Run(call, agent));
          return agent;
        },
        stream: (_, agent) => runs.get(agent)!,
      },
    ],
  },
]);
