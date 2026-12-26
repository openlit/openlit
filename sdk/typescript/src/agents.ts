/** Helpers for agents that run elsewhere, and only tell what they did. */
import { SpanKind, type Context } from '@opentelemetry/api';
import type { InputMessages, MessagePart, OutputMessage } from '@opentelemetry/genai-util';
import { inputMessages, outputMessage, text, type Agent, type Inference } from './chat';
import type { Call } from './integration';
import { defined, type Operation } from './operation';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_CONVERSATION_ID,
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  GEN_AI_USAGE_COST,
} from './semconv';

interface Workflow {
  name?: string;
  conversationId?: string;
  input: InputMessages;
  parentContext?: Context;
}

/** Start a workflow, which OpenTelemetry's handler has no method for yet. */
export function startWorkflow(call: Call, workflow: Workflow): Operation | undefined {
  const { name, conversationId, input, parentContext } = workflow;
  return call.operation({
    name: name ? `invoke_workflow ${name}` : 'invoke_workflow',
    kind: SpanKind.INTERNAL,
    attributes: {
      [ATTR_GEN_AI_OPERATION_NAME]: 'invoke_workflow',
      [ATTR_GEN_AI_AGENT_NAME]: name,
      [ATTR_GEN_AI_CONVERSATION_ID]: conversationId,
      [ATTR_GEN_AI_INPUT_MESSAGES]: input.length ? JSON.stringify(input) : undefined,
    },
    nested: true,
    parentContext,
  });
}

/** Record the output of an agent or a workflow. */
export function setOutput(invocation: Operation | Agent, message: OutputMessage): void {
  if ('addOutputMessages' in invocation) invocation.addOutputMessages([message]);
  else invocation.setAttribute(ATTR_GEN_AI_OUTPUT_MESSAGES, JSON.stringify([message]));
}

/** Record what an agent answered: text, or data it was asked to give. */
export function setAnswer(agent: Agent, answer: unknown): void {
  const content = typeof answer === 'string' ? answer : (JSON.stringify(answer) ?? '');
  if (content) agent.addOutputMessages([outputMessage([{ type: 'text', content }])]);
}

export function prompt(value: unknown) {
  return text(value) ? inputMessages(value) : undefined;
}

export function setConversation(invocation: Agent | Inference, id: unknown): void {
  if (text(id)) invocation.setAttribute(ATTR_GEN_AI_CONVERSATION_ID, String(id));
}

export function setReportedCost(agent: Agent, cost: number | undefined): void {
  if (cost) agent.setAttribute(GEN_AI_USAGE_COST, cost);
}

/** The part of the next request that carries a tool's result. */
export function toolResponse(id: unknown, response: unknown): MessagePart {
  return defined({ type: 'tool_call_response', id: text(id), response: response ?? null });
}
