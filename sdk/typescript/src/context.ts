/**
 * Attributes, sessions and agent versions for a piece of code.
 *
 * Values live on the OpenTelemetry context, so they follow the trace through async
 * code without any state of our own.
 */
import { context, createContextKey, type Attributes, type Context } from '@opentelemetry/api';
import { ATTR_GEN_AI_AGENT_VERSION, ATTR_GEN_AI_CONVERSATION_ID } from './semconv';

const ATTRIBUTES = createContextKey('openlit.attributes');

/** The attributes set by the code around this. */
export function scopedAttributes(ctx: Context = context.active()): Attributes | undefined {
  return ctx.getValue(ATTRIBUTES) as Attributes | undefined;
}

/**
 * Add attributes to every span created while `fn` runs. Calls inside others add to
 * the outer ones.
 *
 * @example
 * await openlit.attributes({ team: 'search', 'user.id': id }, () => agent.run(question));
 */
export function attributes<T>(values: Attributes, fn: () => T): T {
  const merged = { ...scopedAttributes(), ...values };
  return context.with(context.active().setValue(ATTRIBUTES, merged), fn);
}

/**
 * Record `id` as `gen_ai.conversation.id` while `fn` runs.
 *
 * Frameworks that already have a conversation or thread id report it on their own.
 * OpenLIT never makes one up: the GenAI conventions rule that out.
 */
export function session<T>(id: string, fn: () => T): T {
  return attributes({ [ATTR_GEN_AI_CONVERSATION_ID]: id }, fn);
}

/**
 * Record your own label as `gen_ai.agent.version` while `fn` runs. The automatic
 * `openlit.agent.version_hash` is recorded either way.
 */
export function agentVersion<T>(version: string, fn: () => T): T {
  return attributes({ [ATTR_GEN_AI_AGENT_VERSION]: version }, fn);
}
