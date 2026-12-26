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
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_REQUEST_SERVICE_TIER,
  GEN_AI_RESPONSE_SERVICE_TIER,
  GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
} from './semconv';
import { isClosedEarly, isNamedAfterApp, MODEL_CALLS } from './upstream';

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
  // The AI SDK puts its metrics on the span as well.
  'gen_ai.client.operation.duration': undefined,
  'gen_ai.client.operation.time_to_first_chunk': undefined,
  'gen_ai.client.operation.time_per_output_chunk': undefined,
  'gen_ai.execute_tool.duration': undefined,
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

/** What only Strands sets, which records under the name of the app. */
const STRANDS = 'gen_ai.event.start_time';
const STRANDS_ONLY = [
  STRANDS,
  'gen_ai.event.end_time',
  'gen_ai.agent.tools',
  'gen_ai.tool.status',
  'name',
];
const ofStrands = new WeakSet<Span>();

/** Take out what Strands repeats, and put the rest where the conventions have it. */
export function tidyStrands(span: Span): void {
  const { attributes } = span;
  if (!(STRANDS in attributes)) return;
  ofStrands.add(span);
  for (const key of STRANDS_ONLY) delete attributes[key];
  if (isNamedAfterApp(span)) delete attributes[ATTR_GEN_AI_PROVIDER_NAME];
  const prompt = attributes['system_prompt'];
  delete attributes['system_prompt'];
  if (prompt !== undefined) {
    const said = parseJson(prompt);
    const content = typeof said === 'string' ? said : String(prompt);
    attributes[ATTR_GEN_AI_SYSTEM_INSTRUCTIONS] ??= JSON.stringify([{ type: 'text', content }]);
  }
  const operation = attributes[ATTR_GEN_AI_OPERATION_NAME];
  if (operation === undefined || operation === 'execute_tool') {
    // The model calls and the tool's own arguments and result say the same.
    delete attributes[ATTR_GEN_AI_INPUT_MESSAGES];
    delete attributes[ATTR_GEN_AI_OUTPUT_MESSAGES];
  }
}

/** The names under which libraries record model calls without any metrics. */
const SCOPES_WITHOUT_METRICS =
  /^(com\.anthropic\.sdk\.|mistralai_sdk_tracer|@opentelemetry\/instrumentation-(anthropic|aws-sdk)$)/;
const isWithoutMetrics = (span: Span) =>
  ofStrands.has(span) || SCOPES_WITHOUT_METRICS.test(span.instrumentationScope.name);

/** Leave the status of a success alone, as only an app may say that its work went well. */
export function unsetSuccess(span: Span): void {
  const isGenAI = ATTR_GEN_AI_OPERATION_NAME in span.attributes || ofStrands.has(span);
  if (isGenAI && span.status.code === SpanStatusCode.OK) {
    (span as { status: SpanStatus }).status = { code: SpanStatusCode.UNSET };
  }
}

/** Give a model call the name and kind the conventions have for it. */
export function useCurrentForm(span: Span, operation: string): void {
  if (isWithoutMetrics(span)) {
    // Mistral's client and Strands say INTERNAL. The SDK has no methods for these.
    (span as { kind: SpanKind }).kind = SpanKind.CLIENT;
    // HTTP has a span of its own.
    for (const key of Object.keys(span.attributes)) {
      if (/^(http|url)\./.test(key)) delete span.attributes[key];
    }
  }
  const model = span.attributes[ATTR_GEN_AI_REQUEST_MODEL];
  if (span.name.startsWith(operation) && (span.name !== operation || !model)) return;
  span.updateName(model ? `${operation} ${String(model)}` : operation);
}

/** Without a name of its own, an agent does not have its model's. */
export function nameAgent(span: Span): void {
  const { attributes } = span;
  const model = attributes[ATTR_GEN_AI_REQUEST_MODEL];
  if (attributes[ATTR_GEN_AI_AGENT_NAME] === undefined && span.name === `invoke_agent ${model}`) {
    span.updateName('invoke_agent');
  }
}

const media = new WeakSet<object>();

/** Note that a call makes speech, a transcript, an image or a video: these give no reason. */
export function noteMedia(span: ApiSpan): void {
  media.add(span);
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
  } else if (!unfinished && media.has(span)) {
    delete attributes[ATTR_GEN_AI_RESPONSE_FINISH_REASONS];
    return;
  }
  const reasons = given.map(name);
  span.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, reasons);
  const output = attributes[ATTR_GEN_AI_OUTPUT_MESSAGES];
  if (typeof output !== 'string') return;
  const isNamed = reasons.every((reason, index) => reason === given[index]);
  if (!unfinished && isNamed && output.includes('"finish_reason"')) return;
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
  if (!isWithoutMetrics(span)) return;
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
