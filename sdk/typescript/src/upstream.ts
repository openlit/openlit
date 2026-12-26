/**
 * What the conventions have and OpenTelemetry's packages do not do yet.
 *
 * It is added to those packages once, so that every instrumentation gets it: ours,
 * OpenTelemetry's, and the telemetry some libraries have built in. A part can be
 * deleted once the package has it.
 *
 * This is the only module that uses what the packages keep private, so it is the
 * place to look when a new version of one breaks something. `tests/upstream.test.mjs`
 * checks that everything used here still exists.
 */
import {
  context,
  createContextKey,
  createNoopMeter,
  diag,
  trace,
  type Attributes,
  type AttributeValue,
  type Context,
  type Span,
  type SpanOptions,
  type SpanStatus,
  type TimeInput,
  SpanStatusCode,
  ProxyTracerProvider,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import { hrTime } from '@opentelemetry/core';
import { TelemetryHandler } from '@opentelemetry/genai-util';
import {
  ATTR_ERROR_TYPE,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
} from '@opentelemetry/semantic-conventions';
import type { SpanProcessor } from '@opentelemetry/sdk-trace';
import { defined, errorTypeOf, failure, recordError } from './operation';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_CONVERSATION_ID,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_PROVIDER_NAME,
  GEN_AI_AGENT_INVOCATION_ROOT,
} from './semconv';
import { version } from './version';

type WithAttributes = Span & { attributes?: Attributes };
type StartSpan = Tracer['startSpan'];

/** Operations that are themselves a model call, and so have a cost of their own. */
export const MODEL_CALLS: ReadonlySet<unknown> = new Set([
  'chat',
  'text_completion',
  'generate_content',
  'realtime_inference',
]);
const AGENTS: ReadonlySet<unknown> = new Set(['invoke_agent', 'invoke_workflow']);

const extended = Symbol.for('openlit.extended');
const parents = new WeakMap<Span, WithAttributes>();

const CAPTURE = createContextKey('openlit.capture');

/** Call `fn`, and give back the first span it starts along with its result. */
export function captureSpan<T>(fn: () => T): [result: T, span: Span | undefined] {
  const captured: { span?: Span } = {};
  const result = context.with(context.active().setValue(CAPTURE, captured), fn);
  return [result, captured.span];
}

/** Remember what a span is part of, whoever started it. */
export function rememberParent(span: Span, ctx: Context): void {
  const captured = ctx.getValue(CAPTURE) as { span?: Span } | undefined;
  if (captured) captured.span ??= span;
  const parent = trace.getSpan(ctx);
  if (parent) parents.set(span, parent);
}

type ContextSource = () => Context | undefined;
const sources = new Set<ContextSource>();

/**
 * Follow a framework that keeps track of its spans itself, and does not make them
 * active. Without this, what its tools and models do would start traces of its own.
 */
export function followContext(source: ContextSource): void {
  sources.add(source);
}

/** The context new spans belong in: a framework's, when it is further in. */
function currentContext(ctx: Context = context.active()): Context {
  for (const source of sources) {
    const inner = source();
    const span = inner && trace.getSpan(inner);
    if (!span || isWithin(trace.getSpan(ctx), span)) continue;
    ctx = trace.setSpan(ctx, span);
  }
  return ctx;
}

function isWithin(span: Span | undefined, outer: Span): boolean {
  for (; span; span = parents.get(span)) if (span === outer) return true;
  return false;
}

/** The span of a tool that is being run right now, and nothing deeper. */
export function activeTool(name: string): Span | undefined {
  const span = trace.getSpan(currentContext()) as WithAttributes & { name?: string };
  if (span?.attributes?.[ATTR_GEN_AI_OPERATION_NAME] !== 'execute_tool') return undefined;
  // Frameworks may put the server's name before the tool's.
  return span.name?.endsWith(name) ? span : undefined;
}

/** Find the agent a span works for. */
export function enclosingAgent(span: Span | undefined): Attributes | undefined {
  let parent = span && parents.get(span);
  while (parent) {
    if (isAgent(parent.attributes)) return parent.attributes;
    parent = parents.get(parent);
  }
  return undefined;
}

/** The session of the nearest agent or workflow around a span that has one. */
export function enclosingConversation(span: Span): AttributeValue | undefined {
  let parent = parents.get(span);
  while (parent) {
    const conversation = parent.attributes?.[ATTR_GEN_AI_CONVERSATION_ID];
    if (isAgent(parent.attributes) && conversation !== undefined) return conversation;
    parent = parents.get(parent);
  }
  return undefined;
}

export function isAgent(attributes: Attributes | undefined): boolean {
  return AGENTS.has(attributes?.[ATTR_GEN_AI_OPERATION_NAME]);
}

function agentName(attributes: Attributes | undefined): string | undefined {
  return attributes?.[ATTR_GEN_AI_AGENT_NAME] as string | undefined;
}

/** The innermost agent at work in a context. */
function activeAgent(ctx: Context): Attributes | undefined {
  const span = trace.getSpan(ctx) as WithAttributes | undefined;
  return isAgent(span?.attributes) ? span?.attributes : enclosingAgent(span);
}

/** The kind of call that must not be recorded again by what it calls. */
function kindOfCall(operation: unknown): 'model' | 'embeddings' | undefined {
  if (MODEL_CALLS.has(operation)) return 'model';
  return operation === 'embeddings' ? 'embeddings' : undefined;
}

/**
 * Tell whether a call is already being recorded. A framework that records its model
 * calls often makes them through a client that would record them once more.
 */
function isRecorded(operation: unknown, ctx: Context): boolean {
  const kind = kindOfCall(operation);
  if (!kind) return false;
  const active = trace.getSpan(ctx) as WithAttributes | undefined;
  return kindOfCall(active?.attributes?.[ATTR_GEN_AI_OPERATION_NAME]) === kind;
}

/** Stand in for a span that would repeat its parent. What it calls joins the parent. */
function repeatOf(parent: WithAttributes): Span {
  const span: WithAttributes = trace.wrapSpanContext(parent.spanContext());
  span.attributes = parent.attributes;
  parents.set(span, parent);
  return span;
}

/** A framework may not know where its calls go. The client it makes them with does. */
function addServer(span: WithAttributes, known: Attributes = {}): void {
  const { attributes } = span;
  if (!attributes) return;
  for (const key of [ATTR_SERVER_ADDRESS, ATTR_SERVER_PORT]) {
    if (known[key] !== undefined) attributes[key] ??= known[key];
  }
  const provider = known[ATTR_GEN_AI_PROVIDER_NAME];
  if (!provider || !isNamedAfterApp(span)) return;
  attributes[ATTR_GEN_AI_PROVIDER_NAME] = provider;
  for (let outer = parents.get(span); outer; outer = parents.get(outer)) {
    if (isNamedAfterApp(outer)) outer.attributes![ATTR_GEN_AI_PROVIDER_NAME] = provider;
  }
}

/** Strands gives the name of the app's service as the provider, and records under it. */
export function isNamedAfterApp(span: WithAttributes): boolean {
  const provider = span.attributes?.[ATTR_GEN_AI_PROVIDER_NAME];
  const { instrumentationScope } = span as { instrumentationScope?: { name: string } };
  return provider !== undefined && provider === instrumentationScope?.name;
}

function extendTracer(tracer: Tracer): void {
  const prototype = Object.getPrototypeOf(tracer) as Tracer & { [extended]?: true };
  if (prototype[extended]) return;
  const startSpan: StartSpan = prototype.startSpan;
  prototype.startSpan = function (name: string, options?: SpanOptions, ctx?: Context): Span {
    const parentContext = currentContext(ctx);
    const operation = options?.attributes?.[ATTR_GEN_AI_OPERATION_NAME];
    if (!options?.root && isRecorded(operation, parentContext)) {
      const recordedCall = trace.getSpan(parentContext)!;
      addServer(recordedCall, options?.attributes);
      return repeatOf(recordedCall);
    }
    return startSpan.call(this, name, options, parentContext);
  };
  prototype[extended] = true;
}

/** A handler that records spans as usual, and no metrics. */
function withoutMetrics(handler: TelemetryHandler): TelemetryHandler {
  const quiet = Object.create(handler);
  for (const name of Object.getOwnPropertyNames(TelemetryHandler.prototype)) {
    if (name.startsWith('record')) quiet[name] = () => {};
  }
  return quiet;
}

/** The metrics of agents and tools, which the processor records when nobody else has. */
export const AGENT_METRICS = [
  'recordInvokeAgentDuration',
  'recordInvokeAgentInferenceCalls',
  'recordInvokeAgentToolCalls',
  'recordExecuteToolDuration',
] as const satisfies readonly (keyof TelemetryHandler)[];
type AgentMetric = (typeof AGENT_METRICS)[number];
const recorded = new WeakMap<Span, Set<AgentMetric>>();

export function isMetricRecorded(span: Span, metric: AgentMetric): boolean {
  return recorded.get(span)?.has(metric) ?? false;
}

function noteAgentMetrics(prototype: TelemetryHandler): void {
  for (const name of AGENT_METRICS) {
    const record = prototype[name];
    prototype[name] = function (value, attributes, ctx) {
      const span = ctx && trace.getSpan(ctx);
      if (span) recorded.set(span, (recorded.get(span) ?? new Set()).add(name));
      record.call(this, value, attributes, ctx);
    };
  }
}

/** What broke a stream, for failures that are reported without it. */
const streamErrors = new WeakMap<Span, unknown>();
const closedEarly = new WeakSet<Span>();

/** Remember that the app stopped reading before the end, which is not a failure. */
export function markClosedEarly(span: Span): void {
  closedEarly.add(span);
}

export function isClosedEarly(span: Span): boolean {
  return closedEarly.has(span);
}

const endings = new WeakMap<Span, () => void>();

export function isFailed(span: Span): boolean {
  return (span as { status?: SpanStatus }).status?.code === SpanStatusCode.ERROR;
}

/** Add to somebody else's span at the last moment, however it comes to end. */
export function beforeEnd(span: Span, add: () => void): void {
  endings.set(span, add);
}

export function runBeforeEnd(span: Span): void {
  endings.get(span)?.();
  endings.delete(span);
}

/**
 * Hold a span that its library ends without saying what went wrong, until we know. Call what
 * this returns when it went well, or with the error when it did not. `isUnclear` tells
 * whether there may be an error to wait for.
 */
export function holdEnd(
  span: Span,
  isUnclear: (span: Span) => boolean
): (outcome?: { error?: unknown }) => void {
  const { end } = span;
  let known: { error?: unknown } | undefined;
  let endTime: TimeInput | undefined;
  const finish = () => {
    span.end = end;
    if (known && 'error' in known) {
      const { exception, statusDescription } = failure(known.error);
      recordError(span, exception, statusDescription);
      if (!hasErrorType(span)) span.setAttribute(ATTR_ERROR_TYPE, errorTypeOf(exception));
    }
    span.end(endTime);
  };
  span.end = (time = hrTime()) => {
    if (endTime) return;
    endTime = time;
    if (known || !isUnclear(span)) return finish();
    // In case we are never told.
    setImmediate(() => known || finish());
  };
  return (outcome = {}) => {
    if (known) return;
    known = outcome;
    if (endTime) finish();
  };
}

const hasErrorType = (span: Span) =>
  (span as WithAttributes).attributes?.[ATTR_ERROR_TYPE] !== undefined;

function noteClosing(iterator: any, onClose: () => void): void {
  const close = iterator?.return;
  if (typeof close !== 'function') return;
  iterator.return = function (...args: unknown[]) {
    onClose();
    return close.apply(this, args);
  };
}

/** Tell streams apart that end, that the app closes, and that break. */
function extendStreams(prototype: TelemetryHandler): void {
  const wrapAsyncStream: (stream: any, options: any) => any = prototype.wrapAsyncStream;
  prototype.wrapAsyncStream = function (stream, options) {
    const { invocation } = options;
    const span = trace.getSpan(invocation.getContext())!;
    const { controller } = stream as { controller?: AbortController };
    const onClose = () => void (invocation.isEnded() || markClosedEarly(span));
    const wrapped = wrapAsyncStream.call(this, stream, {
      ...options,
      onEnd() {
        // Clients end a stream that the app has aborted without an error.
        if (controller?.signal?.aborted) onClose();
        return options.onEnd?.();
      },
      onError(error: unknown) {
        streamErrors.set(span, error);
        return options.onError?.(error);
      },
    });
    const iterate = wrapped[Symbol.asyncIterator];
    wrapped[Symbol.asyncIterator] = function () {
      const iterator = iterate.call(this);
      noteClosing(iterator, onClose);
      return iterator;
    };
    if (typeof wrapped.next === 'function') noteClosing(wrapped, onClose);
    return wrapped;
  };
}

/** Say what went wrong in the span's status, and record it as an event. */
function extendFailing(): void {
  // The class that has the method is not exported, so take it from an instance.
  let owner = new TelemetryHandler({
    instrumentationName: 'openlit',
    instrumentationVersion: version,
    tracerProvider: new ProxyTracerProvider(),
    meterProvider: { getMeter: createNoopMeter },
  }).startTool({ toolName: '' });
  while (!Object.hasOwn(owner, 'fail')) owner = Object.getPrototypeOf(owner);
  const { fail } = owner;
  owner.fail = function (error, endTime) {
    const span = trace.getSpan(this.getContext())!;
    const known = { ...failure(streamErrors.get(span)), ...defined(error) };
    known.statusDescription ??= known.exception?.message || undefined;
    if (known.exception && !this.isEnded()) span.recordException(known.exception);
    fail.call(this, known, endTime);
  };
}

function extendHandler(): void {
  const prototype = TelemetryHandler.prototype as TelemetryHandler & { [extended]?: true };
  if (prototype[extended]) return;
  extendFailing();
  extendStreams(prototype);
  noteAgentMetrics(prototype);
  const { startInference, startEmbedding, startTool, startLocalAgent } = prototype;
  prototype.startInference = function (options) {
    const ctx = currentContext(options.parentContext);
    if (isRecorded(options.operationName ?? 'chat', ctx)) {
      return startInference.call(withoutMetrics(this), options);
    }
    const agent = agentName(activeAgent(ctx));
    if (!agent) return startInference.call(this, options);
    // The conventions have the agent on the metrics of a call, but not on its span.
    const metricAttributes = { [ATTR_GEN_AI_AGENT_NAME]: agent, ...options.metricAttributes };
    return startInference.call(this, { ...options, metricAttributes });
  };
  prototype.startEmbedding = function (options) {
    const repeated = isRecorded('embeddings', currentContext(options.parentContext));
    return startEmbedding.call(repeated ? withoutMetrics(this) : this, options);
  };
  prototype.startTool = function (options) {
    const agent =
      options.agentName ?? agentName(activeAgent(currentContext(options.parentContext)));
    return startTool.call(this, { ...options, agentName: agent });
  };
  prototype.startLocalAgent = function (options = {}) {
    if (activeAgent(currentContext(options.parentContext))) {
      return startLocalAgent.call(this, options);
    }
    const metricAttributes = { [GEN_AI_AGENT_INVOCATION_ROOT]: true, ...options.metricAttributes };
    return startLocalAgent.call(this, { ...options, metricAttributes });
  };
  prototype[extended] = true;
}

/** Add everything above, once. */
export function extendUpstream(provider: TracerProvider): void {
  extendTracer(provider.getTracer('openlit'));
  extendHandler();
}

interface ProviderInternals {
  _activeSpanProcessor?: { _spanProcessors?: SpanProcessor[] };
}

/** Add a processor to a provider the app made, which has no method for that. */
export function addSpanProcessor(provider: TracerProvider, processor: SpanProcessor): boolean {
  const processors = (provider as ProviderInternals)._activeSpanProcessor?._spanProcessors;
  if (!Array.isArray(processors)) {
    diag.warn('openlit: this tracer provider cannot be extended');
    return false;
  }
  // First, so that nothing sees a span before it is complete.
  processors.unshift(processor);
  return true;
}

/** Take a processor out again, so that a later one does not repeat its work. */
export function removeSpanProcessor(provider: TracerProvider, processor: SpanProcessor): void {
  const processors = (provider as ProviderInternals)._activeSpanProcessor?._spanProcessors;
  const index = processors?.indexOf(processor) ?? -1;
  if (index >= 0) processors!.splice(index, 1);
}
