/**
 * Libraries with OpenTelemetry built in, and names the conventions have replaced.
 *
 * Recording these libraries again would only repeat what they do. This turns their
 * telemetry on, and fills in what it leaves out: metrics, and the current names.
 */
import {
  SpanKind,
  SpanStatusCode,
  type Attributes,
  type Span as ApiSpan,
  type SpanStatus,
} from '@opentelemetry/api';
import { hrTime, hrTimeDuration, hrTimeToSeconds } from '@opentelemetry/core';
import type { TelemetryHandler } from '@opentelemetry/genai-util';
import type { Span } from '@opentelemetry/sdk-trace';
import {
  ATTR_ERROR_TYPE,
  ATTR_SERVER_ADDRESS,
  ATTR_SERVER_PORT,
} from '@opentelemetry/semantic-conventions';
import { finishReason, parseJson } from './chat';
import { defined } from './operation';
import {
  ATTR_GEN_AI_AGENT_NAME,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_REQUEST_SERVICE_TIER,
  GEN_AI_RESPONSE_SERVICE_TIER,
  GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
} from './semconv';
import { isClosedEarly, MODEL_CALLS } from './upstream';

/** The switch of each library's own telemetry: the variable, and what turns it off. */
const SWITCHES: Record<string, [variable: string, off: string]> = {
  anthropic: ['ANTHROPIC_OPEN_TELEMETRY', 'false'],
  mistral: ['MISTRAL_SDK_TELEMETRY', 'false'],
  strands: ['STRANDS_OTEL_DISABLED', 'true'],
};
export const BUILT_IN = Object.keys(SWITCHES);

/**
 * Set how libraries record, before any of them loads. What the app has set itself
 * stays. The processor removes content the app does not want, so all ask for it.
 */
export function configureBuiltIn(disabled: ReadonlySet<string>): void {
  const { env } = process;
  for (const [name, [variable, off]] of Object.entries(SWITCHES)) {
    if (disabled.has(name)) env[variable] = off;
  }
  // Its default sends telemetry to Mistral instead of the app's own provider.
  env.MISTRAL_SDK_TELEMETRY ??= 'global';
  env.ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE ??= 'content';
  // Current names for HTTP, databases and GenAI, and content where it is expected.
  env.OTEL_SEMCONV_STABILITY_OPT_IN ??= [
    'http',
    'database',
    'gen_ai_latest_experimental',
    'gen_ai_tool_definitions',
    'gen_ai_span_attributes_only',
    'gen_ai_usage_on_model_spans_only',
  ].join(',');
}

const RENAMED: Record<string, string | undefined> = {
  'gen_ai.system': ATTR_GEN_AI_PROVIDER_NAME,
  'gen_ai.usage.prompt_tokens': ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  'gen_ai.usage.completion_tokens': ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  'gen_ai.usage.cache_read_input_tokens': ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  'gen_ai.usage.cache_write_input_tokens': GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  'gen_ai.usage.cache_creation.input_tokens': GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  'gen_ai.openai.request.service_tier': GEN_AI_REQUEST_SERVICE_TIER,
  'gen_ai.openai.response.service_tier': GEN_AI_RESPONSE_SERVICE_TIER,
  'anthropic.response.service_tier': GEN_AI_RESPONSE_SERVICE_TIER,
  'openai.request.service_tier': GEN_AI_REQUEST_SERVICE_TIER,
  'openai.response.service_tier': GEN_AI_RESPONSE_SERVICE_TIER,
  // The sum of the other two.
  'gen_ai.usage.total_tokens': undefined,
};
const PROVIDERS: Record<string, string> = { mistral_ai: 'mistral' };

/** Move values to the names the conventions have now. */
export function useCurrentNames(attributes: Attributes): void {
  for (const [old, current] of Object.entries(RENAMED)) {
    if (!(old in attributes)) continue;
    if (current) attributes[current] ??= attributes[old];
    delete attributes[old];
  }
  const stopReason = attributes['anthropic.message.stop_reason'];
  if (stopReason) attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS] ??= [String(stopReason)];
  delete attributes['anthropic.message.stop_reason'];
  const provider = PROVIDERS[String(attributes[ATTR_GEN_AI_PROVIDER_NAME])];
  if (provider) attributes[ATTR_GEN_AI_PROVIDER_NAME] = provider;
}

/** The names under which libraries record model calls without any metrics. */
const WITHOUT_METRICS =
  /^(com\.anthropic\.sdk\.|mistralai_sdk_tracer|@opentelemetry\/instrumentation-(anthropic|aws-sdk)$)/;

/** Give a model call the name and kind the conventions have for it. */
export function useCurrentForm(span: Span, operation: string): void {
  if (WITHOUT_METRICS.test(span.instrumentationScope.name)) {
    // Mistral's client says INTERNAL. The SDK has no methods for these.
    (span as { kind: SpanKind }).kind = SpanKind.CLIENT;
    // Only an app may say that a call went well, and HTTP has a span of its own.
    if (span.status.code === SpanStatusCode.OK) {
      (span as { status: SpanStatus }).status = { code: SpanStatusCode.UNSET };
    }
    for (const key of Object.keys(span.attributes)) {
      if (/^(http|url)\./.test(key)) delete span.attributes[key];
    }
  }
  if (span.name.startsWith(operation)) return;
  const model = span.attributes[ATTR_GEN_AI_REQUEST_MODEL];
  span.updateName(model ? `${operation} ${String(model)}` : operation);
}

/**
 * Name why each answer ended the way the conventions do, on the answer as well. Where the
 * provider did not get to say, it is because the app stopped reading or something failed.
 */
export function completeFinishReasons(span: Span, operation: string): void {
  const { attributes } = span;
  const closed = isClosedEarly(span);
  if (!closed && !MODEL_CALLS.has(operation)) return;
  const unknown = closed ? 'interrupted' : 'error';
  // OpenTelemetry's packages put an error where the reason is missing.
  const name = (reason: unknown) => {
    const known = finishReason(reason) ?? unknown;
    return closed && known === 'error' ? unknown : known;
  };
  let given = attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS] as string[] | undefined;
  const unfinished = closed || span.status.code === SpanStatusCode.ERROR;
  if (!given?.length) {
    if (!unfinished) return;
    given = [unknown];
  }
  const reasons = given.map(name);
  span.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, reasons);
  const output = attributes[ATTR_GEN_AI_OUTPUT_MESSAGES];
  if (typeof output !== 'string' || (!unfinished && output.includes('"finish_reason"'))) return;
  const messages = parseJson(output);
  if (!Array.isArray(messages) || messages.length !== reasons.length) return;
  const complete = messages.map((message, index) => ({
    ...message,
    finish_reason: message.finish_reason ? name(message.finish_reason) : reasons[index],
  }));
  span.setAttribute(ATTR_GEN_AI_OUTPUT_MESSAGES, JSON.stringify(complete));
}

const chunks = new WeakMap<object, number[]>();

/** Note that a chunk with output arrived, for a library that does not time its streams. */
export function timeChunk(span: ApiSpan): void {
  const { startTime } = span as Span;
  const times = chunks.get(span) ?? [];
  chunks.set(span, times);
  times.push(hrTimeToSeconds(hrTimeDuration(startTime, hrTime())));
  if (times.length === 1) span.setAttribute(GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK, times[0]!);
}

export function secondsOf({ duration: [seconds, nanoseconds] }: Span): number {
  return seconds + nanoseconds / 1e9;
}

/** Record the metrics of a model call from its span, if nothing else does. */
export function recordMissingMetrics(
  handler: TelemetryHandler,
  span: Span,
  agentName?: string
): void {
  if (!WITHOUT_METRICS.test(span.instrumentationScope.name)) return;
  const { attributes } = span;
  const labels = defined({
    ...Object.fromEntries(
      [
        ATTR_GEN_AI_OPERATION_NAME,
        ATTR_GEN_AI_PROVIDER_NAME,
        ATTR_GEN_AI_REQUEST_MODEL,
        ATTR_GEN_AI_RESPONSE_MODEL,
        GEN_AI_RESPONSE_SERVICE_TIER,
        ATTR_SERVER_ADDRESS,
        ATTR_SERVER_PORT,
        ATTR_ERROR_TYPE,
      ].map((key) => [key, attributes[key]])
    ),
    [ATTR_GEN_AI_AGENT_NAME]: agentName,
  });
  const duration = secondsOf(span);
  const tokens = (key: string) => attributes[key] as number | undefined;
  const inputTokenCount = tokens(ATTR_GEN_AI_USAGE_INPUT_TOKENS);
  if (attributes[ATTR_GEN_AI_OPERATION_NAME] === 'embeddings') {
    handler.recordEmbeddingsDuration(duration, labels);
    handler.recordEmbeddingsTokenUsage(inputTokenCount, labels);
    return;
  }
  handler.recordInferenceDuration(duration, labels);
  const chunkLabels: Attributes = { ...labels };
  delete chunkLabels[ATTR_ERROR_TYPE];
  const [first, ...rest] = chunks.get(span) ?? [];
  if (first !== undefined) handler.recordTimeToFirstChunk(first, chunkLabels);
  rest.forEach((time, index) => {
    handler.recordTimePerOutputChunk(time - (index ? rest[index - 1]! : first!), chunkLabels);
  });
  handler.recordInferenceTokenUsage(
    {
      inputTokenCount,
      outputTokenCount: tokens(ATTR_GEN_AI_USAGE_OUTPUT_TOKENS),
      cacheReadTokenCount: tokens(ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS),
      cacheWriteTokenCount: tokens(GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS),
    },
    labels
  );
}
