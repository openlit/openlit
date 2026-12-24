/** What `init()` takes, and the environment variable behind each option. */
import { diag, type Attributes } from '@opentelemetry/api';
import type { PriceTable } from './pricing';

export interface OpenLITOptions {
  /** Names this service (`OTEL_SERVICE_NAME`). */
  serviceName?: string;
  /** Deployment environment, such as "production" (`deployment.environment.name`). */
  environment?: string;
  /** Where to send telemetry. Prints to the console if unset. */
  otlpEndpoint?: string;
  /** Headers for the endpoint, such as an API key. */
  otlpHeaders?: Record<string, string> | string;
  /** Record prompts and responses on spans. On by default. */
  captureMessageContent?: boolean;
  /** Shorten each recorded text to this many characters. */
  maxContentLength?: number;
  /**
   * Hide secrets and personal data, such as API keys, emails and card numbers, in
   * everything recorded. What is sent to models does not change. Pass
   * `{ label: 'regex' }` to hide more than that.
   */
  redactContent?: boolean | Record<string, string | RegExp>;
  /** Added to every span. For values that change per request, use `openlit.attributes`. */
  customAttributes?: Attributes;
  /** Added to every GenAI metric. Keep the number of different values low. */
  customMetricsAttributes?: Attributes;
  /** Libraries to leave alone, such as `['http']`. */
  disabledInstrumentors?: string[];
  /**
   * Libraries your bundler or an early import keeps OpenLIT from finding, by the name
   * of their instrumentation: `{ openai: OpenAI }`.
   */
  instrumentations?: Record<string, unknown>;
  /** File, URL or object with your own model prices. */
  pricingJson?: string | PriceTable;
  /**
   * Record no token counts for calls whose provider gives none. By default they are
   * estimated from the text.
   */
  disableTokenEstimates?: boolean;
  /** Export each span as it ends. Slow; for debugging. */
  disableBatch?: boolean;
  /** Record no metrics. */
  disableMetrics?: boolean;
  /** Record GPU metrics. */
  collectGpuStats?: boolean;
  /** Record CPU, memory, disk and network metrics. */
  collectSystemMetrics?: boolean;
  /** Record database query parameters. These can hold sensitive data. */
  captureDbParameters?: boolean;
}

type Read = (value: string, variable: string) => unknown;

const text: Read = (value) => value;
const flag: Read = (value) => ['true', '1', 'yes'].includes(value.trim().toLowerCase());
const list: Read = (value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
const count: Read = (value, variable) => {
  if (/^\d+$/.test(value.trim())) return Number(value);
  diag.warn(`openlit: ignoring ${variable}: not a number`);
  return undefined;
};
const object: Read = (value, variable) => {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {
    // Reported below.
  }
  diag.warn(`openlit: ignoring ${variable}: expected a JSON object such as {"key": "value"}`);
  return undefined;
};
const flagOrObject: Read = (value, variable) =>
  value.trimStart().startsWith('{') ? object(value, variable) : flag(value, variable);
const contentMode: Read = (value) => value.trim().toLowerCase() === 'span_only' || flag(value, '');

/**
 * Where to look for each option, the first name first. The environment and OTLP headers are
 * not here, as OpenTelemetry reads those itself: `OTEL_RESOURCE_ATTRIBUTES` and
 * `OTEL_EXPORTER_OTLP_HEADERS`.
 */
const VARIABLES: { [K in keyof OpenLITOptions]?: [read: Read, ...names: string[]] } = {
  serviceName: [text, 'OTEL_SERVICE_NAME'],
  otlpEndpoint: [text, 'OTEL_EXPORTER_OTLP_ENDPOINT'],
  captureMessageContent: [
    contentMode,
    'OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT',
    'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT',
  ],
  maxContentLength: [count, 'OPENLIT_MAX_CONTENT_LENGTH'],
  redactContent: [flagOrObject, 'OPENLIT_REDACT_CONTENT'],
  customAttributes: [object, 'OPENLIT_CUSTOM_ATTRIBUTES'],
  customMetricsAttributes: [object, 'OPENLIT_CUSTOM_METRICS_ATTRIBUTES'],
  disabledInstrumentors: [list, 'OTEL_NODE_DISABLED_INSTRUMENTATIONS'],
  pricingJson: [text, 'OPENLIT_PRICING_JSON'],
  disableTokenEstimates: [flag, 'OPENLIT_DISABLE_TOKEN_ESTIMATES'],
  disableBatch: [flag, 'OPENLIT_DISABLE_BATCH'],
  disableMetrics: [flag, 'OPENLIT_DISABLE_METRICS'],
  collectGpuStats: [flag, 'OPENLIT_COLLECT_GPU_STATS'],
  collectSystemMetrics: [flag, 'OPENLIT_COLLECT_SYSTEM_METRICS'],
  captureDbParameters: [flag, 'OPENLIT_CAPTURE_DB_PARAMETERS'],
};

/** Fill in what the app did not pass from the environment. */
export function resolveOptions(given: OpenLITOptions): OpenLITOptions {
  const resolved: Record<string, unknown> = {};
  for (const [option, [read, ...names]] of Object.entries(VARIABLES)) {
    const name = names.find((candidate) => process.env[candidate]);
    if (name) resolved[option] = read(process.env[name]!, name);
  }
  for (const [option, value] of Object.entries(given)) {
    if (value != null) resolved[option] = value;
  }
  return resolved;
}
