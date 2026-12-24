/**
 * Cursor SDK: what an agent is sent, and the tools it uses.
 *
 * Agents run in a process of their own or in Cursor's cloud, so none of their model
 * requests are seen here. Their tokens are on the agent.
 */
import { prompt, setAnswer } from '../agents';
import { finishReason, number, text, type Agent, type Tool } from '../chat';
import { defineIntegration, type Call, type Patch } from '../integration';
import { defined } from '../operation';
import { ATTR_GEN_AI_AGENT_ID } from '../semconv';

const FINISH_REASONS: Record<string, string> = { finished: 'stop', cancelled: 'interrupted' };

const modelId = (model: any) => text(model?.id) ?? text(model);

/** Follows the tools of a run, as Cursor tells of them. */
class Tools {
  private readonly open = new Map<string, Tool>();

  constructor(
    private readonly call: Call,
    private readonly agent: Agent
  ) {}

  onUpdate({ type, callId, toolCall }: any): void {
    if (type === 'tool-call-started') this.start(callId, toolCall);
    else if (type === 'tool-call-completed') this.end(callId, toolCall);
  }

  private start(id: string, toolCall: any): Tool {
    const isMcp = toolCall?.type === 'mcp';
    const { toolName, args } = toolCall?.args ?? {};
    const tool = this.call.handler.startTool({
      toolName: (isMcp && text(toolName)) || String(toolCall?.type),
      toolCallId: text(id),
      toolType: isMcp ? 'function' : 'extension',
      toolArguments: isMcp ? args : toolCall?.args,
      parentContext: this.agent.getContext(),
      conversationId: text(this.call.instance.agentId),
    });
    this.open.set(id, tool);
    return tool;
  }

  private end(id: string, toolCall: any): void {
    const tool = this.open.get(id) ?? this.start(id, toolCall);
    this.open.delete(id);
    const { status, value, error } = toolCall?.result ?? {};
    tool.setResult(value ?? error);
    if (status === 'error') tool.fail({ errorType: '_OTHER' });
    else tool.stop();
  }

  /** A run that is cancelled leaves its tools unfinished. */
  close(): void {
    for (const tool of this.open.values()) tool.stop();
    this.open.clear();
  }
}

const runs = new WeakMap<Agent, Tools>();

function finish(agent: Agent, result: any): void {
  runs.get(agent)?.close();
  const { status, usage, error } = result ?? {};
  // Cursor counts cached tokens as input too, as the conventions do.
  agent.setUsage(
    defined({
      inputTokenCount: number(usage?.inputTokens),
      outputTokenCount: number(usage?.outputTokens),
      cacheReadTokenCount: number(usage?.cacheReadTokens),
      cacheWriteTokenCount: number(usage?.cacheWriteTokens),
      reasoningTokenCount: number(usage?.reasoningTokens),
    })
  );
  agent.setFinishReasons([FINISH_REASONS[status] ?? finishReason(status) ?? 'stop']);
  setAnswer(agent, result?.structuredOutput ?? result?.result ?? '');
  if (status === 'error') agent.fail({ errorType: text(error?.code) ?? '_OTHER' });
  else agent.stop();
}

const send: Patch<Agent> = {
  on: '',
  method: 'send',
  start(call) {
    const [message, options] = call.args;
    const agent = call.handler.startLocalAgent({
      agentName: 'cursor',
      conversationId: text(call.instance.agentId),
      requestModel: modelId(options?.model ?? call.instance.model),
      inputMessages: prompt(text(message) ?? message?.text),
    });
    agent.setAttribute(ATTR_GEN_AI_AGENT_ID, String(call.instance.agentId));
    runs.set(agent, new Tools(call, agent));
    return agent;
  },
  prepare(agent, call) {
    const { onDelta, ...options } = call.args[1] ?? {};
    call.args[1] = {
      ...options,
      onDelta(event: any) {
        try {
          runs.get(agent)?.onUpdate(event?.update ?? {});
        } catch (error) {
          agent.getDiag().debug('openlit: could not read an update', error);
        }
        return onDelta?.(event);
      },
    };
  },
  // Sending only starts a run. The agent is done when that is.
  observe(result, agent, _, fail) {
    result.then((run: any) => {
      run.wait().then((outcome: unknown) => finish(agent, outcome), fail);
    }, fail);
  },
};

export default defineIntegration('cursor-sdk', [
  {
    name: '@cursor/sdk',
    // `Agent.prompt()` goes through these too.
    patches: [{ on: 'Agent', method: ['create', 'resume'], returns: () => [send] }],
  },
]);
