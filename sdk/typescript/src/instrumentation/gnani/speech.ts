import { Attributes, context, diag, Span, SpanKind, SpanStatusCode, trace, Tracer } from '@opentelemetry/api';
import Config from '../../config';
import Helper, { applyCustomSpanAttributes } from '../../helpers';
import Metrics from '../../otel/metrics';
import S from '../../semantic-convention';

export class GnaniSpan {
  private readonly span: Span;
  private readonly attrs: Attributes;
  private readonly started = performance.now();
  private firstChunk?: number;
  private ended = false;

  constructor(tracer: Tracer, version: string | undefined, endpoint: URL | undefined, operation: string,
    readonly model: string | undefined, transport: string) {
    this.attrs = {
      [S.GEN_AI_OPERATION]: operation,
      [S.GEN_AI_PROVIDER_NAME_OTEL]: 'gnani',
      [S.GEN_AI_REQUEST_IS_STREAM]: ['websocket', 'sse'].includes(transport),
      'gnani.transport': transport,
      'service.name': Config.applicationName,
      'deployment.environment': Config.environment,
      'telemetry.sdk.name': 'openlit',
    };
    if (endpoint) {
      this.attrs[S.SERVER_ADDRESS] = endpoint.hostname;
      this.attrs[S.SERVER_PORT] = Number(endpoint.port || (endpoint.protocol === 'http:' ? 80 : 443));
    }
    if (version) this.attrs[S.GEN_AI_SDK_VERSION] = version;
    if (model) this.attrs[S.GEN_AI_REQUEST_MODEL] = model;
    this.span = tracer.startSpan([operation, model].filter(Boolean).join(' '), {
      kind: SpanKind.CLIENT, attributes: this.attrs,
    });
    applyCustomSpanAttributes(this.span);
  }

  active<T>(call: () => T): T {
    return context.with(trace.setSpan(context.active(), this.span), call);
  }

  set(key: string, value: unknown) {
    if (typeof value === 'string' || typeof value === 'number' || (Array.isArray(value) && value.every(v => typeof v === 'string'))) this.attrs[key] = value;
  }

  text(key: string, role: string, value: unknown) {
    if (Config.captureMessageContent && typeof value === 'string' && value) {
      const limit = Config.maxContentLength;
      const content = limit && limit > 0 && value.length > limit ? value.slice(0, limit) + '...' : value;
      this.set(key, JSON.stringify([{ role, parts: [{ type: 'text', content }] }]));
    }
  }

  chunk() {
    this.firstChunk ??= (performance.now() - this.started) / 1000;
  }

  finish(error?: unknown, units?: number, cost?: number) {
    if (this.ended) return;
    this.ended = true;
    try {
      const dims: Attributes = {};
      for (const key of [S.GEN_AI_OPERATION, S.GEN_AI_PROVIDER_NAME_OTEL, S.GEN_AI_REQUEST_MODEL,
        S.GEN_AI_RESPONSE_MODEL, S.SERVER_ADDRESS, S.SERVER_PORT, 'service.name', 'deployment.environment', 'telemetry.sdk.name']) {
        if (this.attrs[key] !== undefined) dims[key] = this.attrs[key];
      }
      if (error !== undefined) {
        dims[S.ERROR_TYPE] = this.attrs[S.ERROR_TYPE] = error instanceof Error ? error.name : '_OTHER';
        this.span.setStatus({ code: SpanStatusCode.ERROR });
      }
      const rate = this.model && Config.pricingInfo?.audio?.[this.model];
      if (error === undefined && units !== undefined && typeof rate === 'number' && Number.isFinite(rate) && rate >= 0) {
        cost = rate * units;
      }
      if (error === undefined && cost !== undefined) {
        this.set(S.GEN_AI_USAGE_COST, cost);
        this.set('gen_ai.usage.cost.currency', 'USD');
        if (!Config.disableMetrics) Metrics.genaiCost?.record(cost, dims);
      }
      this.span.setAttributes(this.attrs);
      if (!Config.disableMetrics) {
        for (const [key, kind] of [[S.GEN_AI_USAGE_INPUT_TOKENS, 'input'], [S.GEN_AI_USAGE_OUTPUT_TOKENS, 'output']]) {
          const tokens = this.attrs[key];
          if (typeof tokens === 'number') Metrics.genaiClientUsageTokens?.record(tokens, { ...dims, [S.GEN_AI_TOKEN_TYPE]: kind });
        }
        Metrics.genaiClientOperationDuration?.record((performance.now() - this.started) / 1000, dims);
        if (this.firstChunk !== undefined) Metrics.genaiClientTimeToFirstChunk?.record(this.firstChunk, dims);
      }
      if (!Config.disableEvents) Helper.emitInferenceEvent(this.span, this.attrs);
    } catch {
      diag.debug('Could not record Gnani telemetry');
    } finally {
      this.span.end();
    }
  }
}

// Observe only what the caller reads. No tee, background reader, or buffered copy of audio.
export function observeStream<T>(
  source: ReadableStream<T>, chunk: (value: T) => void,
  end: (error?: unknown, complete?: boolean) => void,
) {
  // Locking the source lets us observe cancellation even if the caller never reads.
  // Do not pull until requested, and deliver a pending last chunk before closing.
  const reader = source.getReader();
  let pulling = false, closed = false, settled = false;
  const settle = (error?: unknown, complete = false) => {
    if (settled) return false;
    settled = true;
    end(error, complete);
    reader.releaseLock();
    return true;
  };
  return new ReadableStream<T>({
    start(controller) {
      reader.closed.then(() => {
        closed = true;
        if (!pulling && settle(undefined, true)) controller.close();
      }, error => { if (settle(error ?? new Error())) controller.error(error); });
    },
    async pull(controller) {
      pulling = true;
      try {
        const item = await reader.read();
        if (settled) return;
        if (!item.done) {
          chunk(item.value);
          controller.enqueue(item.value);
        }
        if ((item.done || closed) && settle(undefined, true)) controller.close();
      } catch (error) {
        if (settle(error ?? new Error())) controller.error(error);
      } finally {
        pulling = false;
      }
    },
    async cancel(reason) {
      if (settled) return;
      // Mark settled before cancelling, since reader.closed also resolves here.
      settled = true;
      try { await reader.cancel(reason); }
      finally { end(undefined, false); reader.releaseLock(); }
    },
  }, { highWaterMark: 0 });
}
