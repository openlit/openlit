/** The one place OpenLIT adds to spans, whichever instrumentation made them. */
import {
  diag,
  ROOT_CONTEXT,
  SpanKind,
  trace,
  type Attributes,
  type AttributeValue,
  type Context,
  type Histogram,
} from '@opentelemetry/api';
import type { TelemetryHandler } from '@opentelemetry/genai-util';
import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';
import { scopedAttributes } from './context';
import { takeHourInCache, type Pricing } from './pricing';
import {
  completeFinishReasons,
  nameAgent,
  recordMissingMetrics,
  secondsOf,
  tidyStrands,
  unsetSuccess,
  useCurrentForm,
  useCurrentNames,
} from './native';
import { defined } from './operation';
import { mapContent, type Redactor } from './redact';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_CONVERSATION_ID,
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MAX_TOKENS,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_REQUEST_TEMPERATURE,
  ATTR_GEN_AI_REQUEST_TOP_P,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_RETRIEVAL_DOCUMENTS,
  ATTR_GEN_AI_RETRIEVAL_QUERY_TEXT,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  ATTR_GEN_AI_TOOL_NAME,
  ATTR_GEN_AI_TOOL_TYPE,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_AGENT_INVOCATION_ROOT,
  GEN_AI_MEMORY_QUERY_TEXT,
  GEN_AI_MEMORY_RECORDS,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  GEN_AI_RESPONSE_CACHED,
  GEN_AI_USAGE_COST,
  GEN_AI_USAGE_COST_CURRENCY,
  OPENLIT_AGENT_VERSION_HASH,
  OPENLIT_FUNCTION_ARGS,
  OPENLIT_FUNCTION_RESULT,
  OPENLIT_USAGE_ESTIMATED,
} from './semconv';
import { estimateTokens } from './tokens';
import {
  enclosingAgent,
  enclosingConversation,
  isAgent,
  isMetricRecorded,
  MODEL_CALLS,
  rememberParent,
  runBeforeEnd,
} from './upstream';
import { agentVersionHash } from './version-hash';

/** What people and models said. Not recorded when content capture is off. */
const CONTENT = [
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  ATTR_GEN_AI_TOOL_CALL_ARGUMENTS,
  ATTR_GEN_AI_TOOL_CALL_RESULT,
  ATTR_GEN_AI_RETRIEVAL_QUERY_TEXT,
  ATTR_GEN_AI_RETRIEVAL_DOCUMENTS,
  GEN_AI_MEMORY_QUERY_TEXT,
  GEN_AI_MEMORY_RECORDS,
  OPENLIT_FUNCTION_ARGS,
  OPENLIT_FUNCTION_RESULT,
];
/** Operations with an answer, that has a reason for where it ends. */
const ANSWERS: ReadonlySet<unknown> = new Set([...MODEL_CALLS, 'invoke_agent', 'fetch_response']);
const METRIC_ATTRIBUTES = [
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_AGENT_NAME,
  OPENLIT_USAGE_ESTIMATED,
];
/** Its agent has the totals, which count much that its calls do not show. */
const COUNTED_BY_AGENT = 'openlit.instrumentation.claude-agent-sdk';

export interface ProcessorOptions {
  pricing: Pricing;
  customAttributes?: Attributes;
  costHistogram?: Histogram;
  captureContent?: boolean;
  maxContentLength?: number;
  /** Fill in token counts the provider did not give. On by default. */
  estimateTokens?: boolean;
  redactor?: Redactor;
  /** Records the metrics some libraries leave out. */
  handler?: TelemetryHandler;
}

/** Adds custom attributes when a span starts, and cost and version as it ends. */
export class OpenLITSpanProcessor implements SpanProcessor {
  /** What each agent at work has called so far, by the attributes of its span. */
  private readonly calls = new WeakMap<Attributes, { model: number; tool: number }>();

  constructor(private readonly options: ProcessorOptions) {}

  onStart(span: Span, parentContext: Context): void {
    rememberParent(span, parentContext);
    const { customAttributes } = this.options;
    if (customAttributes) span.setAttributes(customAttributes);
    const scoped = scopedAttributes(parentContext);
    if (scoped) span.setAttributes(scoped);
  }

  /** The SDK calls this before any exporter sees the span. */
  onEnding(span: Span): void {
    try {
      tidyStrands(span);
      unsetSuccess(span);
      runBeforeEnd(span);
    } catch (error) {
      diag.debug(`openlit: could not complete span ${span.name}`, error);
    }
    const { attributes } = span;
    const operation = attributes[ATTR_GEN_AI_OPERATION_NAME];
    const cacheWrite1h = takeHourInCache(attributes);
    useCurrentNames(attributes);
    if (operation !== undefined) {
      try {
        this.enrich(span, attributes, String(operation), cacheWrite1h);
      } catch (error) {
        diag.debug(`openlit: could not add to span ${span.name}`, error);
      }
    }
    // Everything above has to see the content as it was sent.
    try {
      this.protect(span, attributes);
    } catch (error) {
      // What could not be checked must not be recorded.
      diag.warn(`openlit: dropping the content of span ${span.name}`, error);
      for (const key of CONTENT) delete attributes[key];
    }
  }

  onEnd(): void {}

  async forceFlush(): Promise<void> {}

  async shutdown(): Promise<void> {}

  private enrich(
    span: Span,
    attributes: Attributes,
    operation: string,
    cacheWrite1h?: number
  ): void {
    const agent = enclosingAgent(span);
    const conversation = enclosingConversation(span);
    if (conversation !== undefined && attributes[ATTR_GEN_AI_CONVERSATION_ID] === undefined) {
      span.setAttribute(ATTR_GEN_AI_CONVERSATION_ID, conversation);
    }
    if (isAgent(attributes) && !agent && span.kind === SpanKind.INTERNAL) {
      span.setAttribute(GEN_AI_AGENT_INVOCATION_ROOT, true);
    }
    if (MODEL_CALLS.has(operation) || operation === 'invoke_agent') addVersionHash(span);
    if (operation === 'invoke_agent') nameAgent(span);
    if (ANSWERS.has(operation)) completeFinishReasons(span, operation);
    if (MODEL_CALLS.has(operation) || operation === 'embeddings') {
      useCurrentForm(span, operation);
      const name = agent?.[ATTR_GEN_AI_AGENT_NAME] as string | undefined;
      if (this.options.handler) recordMissingMetrics(this.options.handler, span, name);
    }
    // The conventions want no estimates in the token metrics.
    if (this.options.estimateTokens !== false && MODEL_CALLS.has(operation)) addEstimates(span);
    this.addCost(span, attributes, operation, agent, cacheWrite1h);
    if (this.options.handler) this.addAgentMetrics(this.options.handler, span, operation, agent);
    const result = attributes[ATTR_GEN_AI_TOOL_CALL_RESULT];
    if (result !== undefined) {
      span.setAttribute(ATTR_GEN_AI_TOOL_CALL_RESULT, asToolResult(result));
    }
  }

  /** Record how long agents and tools took, and how many calls each agent made. */
  private addAgentMetrics(
    handler: TelemetryHandler,
    span: Span,
    operation: string,
    agent?: Attributes
  ): void {
    const { attributes } = span;
    const isModelCall = MODEL_CALLS.has(operation);
    // An MCP request has metrics of its own.
    const isTool = operation === 'execute_tool' && span.kind === SpanKind.INTERNAL;
    if (agent && (isModelCall || isTool)) {
      const calls = this.calls.get(agent) ?? { model: 0, tool: 0 };
      this.calls.set(agent, calls);
      calls[isModelCall ? 'model' : 'tool'] += 1;
    }
    const ctx = trace.setSpan(ROOT_CONTEXT, span);
    if (isTool && !isMetricRecorded(span, 'recordExecuteToolDuration')) {
      const name = attributes[ATTR_GEN_AI_AGENT_NAME] ?? agent?.[ATTR_GEN_AI_AGENT_NAME];
      const labels = pick(attributes, [
        ATTR_GEN_AI_TOOL_NAME,
        ATTR_GEN_AI_TOOL_TYPE,
        ATTR_ERROR_TYPE,
      ]);
      if (name) labels[ATTR_GEN_AI_AGENT_NAME] = name;
      handler.recordExecuteToolDuration(secondsOf(span), labels, ctx);
    }
    if (!isAgent(attributes) || span.kind !== SpanKind.INTERNAL) return;
    const names = pick(attributes, [ATTR_GEN_AI_OPERATION_NAME, ATTR_GEN_AI_AGENT_NAME]);
    if (!isMetricRecorded(span, 'recordInvokeAgentDuration')) {
      const more = [ATTR_GEN_AI_REQUEST_MODEL, GEN_AI_AGENT_INVOCATION_ROOT, ATTR_ERROR_TYPE];
      const labels = { ...names, ...pick(attributes, more) };
      handler.recordInvokeAgentDuration(secondsOf(span), labels, ctx);
    }
    // Some agents only show a part of what they do. No calls seen does not mean none made.
    const { model = 0, tool = 0 } = this.calls.get(attributes) ?? {};
    if (model && !isMetricRecorded(span, 'recordInvokeAgentInferenceCalls')) {
      handler.recordInvokeAgentInferenceCalls(model, names, ctx);
    }
    if ((model || tool) && !isMetricRecorded(span, 'recordInvokeAgentToolCalls')) {
      handler.recordInvokeAgentToolCalls(tool, names, ctx);
    }
  }

  private addCost(
    span: Span,
    attributes: Attributes,
    operation: string,
    agent?: Attributes,
    cacheWrite1h?: number
  ): void {
    // Instrumentations price what tokens cannot: images, speech and video. An agent
    // only has a cost when its runtime reported one, as the calls it makes are
    // priced on their own.
    let cost = attributes[GEN_AI_USAGE_COST] as number | undefined;
    if (cost === undefined) {
      cost = this.price(attributes, operation, cacheWrite1h);
      if (cost === undefined) return;
      span.setAttribute(GEN_AI_USAGE_COST, cost);
    }
    span.setAttribute(GEN_AI_USAGE_COST_CURRENCY, 'USD');
    if (!this.options.costHistogram) return;
    const labels = pick(attributes, METRIC_ATTRIBUTES);
    const name = attributes[ATTR_GEN_AI_AGENT_NAME] ?? agent?.[ATTR_GEN_AI_AGENT_NAME];
    if (name) labels[ATTR_GEN_AI_AGENT_NAME] = name;
    this.options.costHistogram.record(cost, labels);
  }

  private price(
    attributes: Attributes,
    operation: string,
    cacheWrite1h?: number
  ): number | undefined {
    const number = (key: string) => attributes[key] as number | undefined;
    const input = number(ATTR_GEN_AI_USAGE_INPUT_TOKENS);
    const output = number(ATTR_GEN_AI_USAGE_OUTPUT_TOKENS);
    if (input === undefined && output === undefined) return undefined;
    const models = [
      attributes[ATTR_GEN_AI_REQUEST_MODEL] as string | undefined,
      attributes[ATTR_GEN_AI_RESPONSE_MODEL] as string | undefined,
    ];
    if (operation === 'embeddings') return this.options.pricing.embedding(models, input ?? 0);
    if (!MODEL_CALLS.has(operation)) return undefined;
    return this.options.pricing.chat(models, {
      input,
      output,
      cacheRead: number(ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS),
      cacheWrite: number(GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS),
      cacheWrite1h,
    });
  }

  /** Leave out, redact or shorten content, as the app asked. */
  private protect(span: Span, attributes: Attributes): void {
    const { captureContent = true, redactor, maxContentLength } = this.options;
    if (!captureContent) for (const key of CONTENT) delete attributes[key];
    if (redactor) {
      redactor.attributes(attributes);
      for (const event of span.events) if (event.attributes) redactor.attributes(event.attributes);
      if (span.status.message) span.status.message = redactor.text(span.status.message);
    }
    // Last, or it could cut a secret short and hide it from the redaction.
    if (maxContentLength && captureContent) {
      for (const key of CONTENT) {
        if (attributes[key] === undefined || key === ATTR_GEN_AI_TOOL_DEFINITIONS) continue;
        attributes[key] = mapContent(attributes[key], (value) => truncate(value, maxContentLength));
      }
    }
  }
}

/** The attributes among these that a span has. */
function pick(attributes: Attributes, keys: readonly string[]): Attributes {
  return defined(Object.fromEntries(keys.map((key) => [key, attributes[key]])));
}

/** Put a tool's result under `value`, unless it is already the object it should be. */
function asToolResult(result: AttributeValue): AttributeValue {
  return JSON.stringify(wrap(parse(result)));
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string' || !/^\s*["[{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function wrap(value: unknown): unknown {
  const keys = value && typeof value === 'object' ? Object.keys(value) : [];
  const isResult = keys.length && keys.every((key) => key === 'value' || key === 'parts');
  return isResult ? value : { value };
}

/** Shorten the text inside a message without breaking its structure. */
function truncate(value: unknown, limit: number): unknown {
  if (typeof value === 'string')
    return value.length > limit ? `${value.slice(0, limit)}...` : value;
  if (Array.isArray(value)) return value.map((item) => truncate(item, limit));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, truncate(item, limit)])
  );
}

/** Fill in token counts the provider did not give. */
function addEstimates(span: Span): void {
  const { attributes } = span;
  const input = attributes[ATTR_GEN_AI_USAGE_INPUT_TOKENS];
  const output = attributes[ATTR_GEN_AI_USAGE_OUTPUT_TOKENS];
  if (input !== undefined && output !== undefined) return;
  if (attributes[GEN_AI_USAGE_COST] !== undefined || attributes[GEN_AI_RESPONSE_CACHED]) return;
  if (span.instrumentationScope.name === COUNTED_BY_AGENT) return;
  const model = attributes[ATTR_GEN_AI_REQUEST_MODEL] ?? attributes[ATTR_GEN_AI_RESPONSE_MODEL];
  const tokens = estimateTokens({
    model: model as string | undefined,
    input: attributes[ATTR_GEN_AI_INPUT_MESSAGES],
    output: attributes[ATTR_GEN_AI_OUTPUT_MESSAGES],
    instructions: attributes[ATTR_GEN_AI_SYSTEM_INSTRUCTIONS],
    tools: attributes[ATTR_GEN_AI_TOOL_DEFINITIONS],
  });
  if (!tokens) return;
  span.setAttributes({
    [ATTR_GEN_AI_USAGE_INPUT_TOKENS]: (input as number | undefined) ?? tokens.input,
    [ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]: (output as number | undefined) ?? tokens.output,
    [OPENLIT_USAGE_ESTIMATED]: true,
  });
}

/** Record the fingerprint of the agent definition behind a call. */
function addVersionHash(span: Span): void {
  const { attributes } = span;
  if (attributes[OPENLIT_AGENT_VERSION_HASH] !== undefined) return;
  const number = (key: string) => attributes[key] as number | undefined;
  const systemInstructions =
    attributes[ATTR_GEN_AI_SYSTEM_INSTRUCTIONS] ??
    systemMessages(attributes[ATTR_GEN_AI_INPUT_MESSAGES]);
  const toolDefinitions = attributes[ATTR_GEN_AI_TOOL_DEFINITIONS];
  const model = attributes[ATTR_GEN_AI_REQUEST_MODEL] as string | undefined;
  // Agents nothing is known about would all seem to be the same one.
  if (!systemInstructions && !toolDefinitions && !model) return;
  const hash = agentVersionHash({
    systemInstructions,
    toolDefinitions,
    model,
    provider: attributes[ATTR_GEN_AI_PROVIDER_NAME] as string | undefined,
    temperature: number(ATTR_GEN_AI_REQUEST_TEMPERATURE),
    topP: number(ATTR_GEN_AI_REQUEST_TOP_P),
    maxTokens: number(ATTR_GEN_AI_REQUEST_MAX_TOKENS),
  });
  span.setAttribute(OPENLIT_AGENT_VERSION_HASH, hash);
}

/** Find instructions sent as part of the chat history. */
function systemMessages(messages: AttributeValue | undefined): unknown {
  const parsed = parse(messages);
  if (!Array.isArray(parsed)) return undefined;
  const parts = parsed
    .filter((message) => message?.role === 'system' || message?.role === 'developer')
    .flatMap((message) => message.parts ?? []);
  return parts.length ? parts : undefined;
}
