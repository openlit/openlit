/**
 * One operation in progress, for what `@opentelemetry/genai-util` has no type for
 * yet: databases, retrieval, memory and MCP. It works like that package's own.
 */
import {
  context,
  diag,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type AttributeValue,
  type Context,
  type DiagLogger,
  type Histogram,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import type { TelemetryHandler } from '@opentelemetry/genai-util';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';

/** What a patch starts: one of ours, or one of the package's. */
export type Invocation = Operation | ReturnType<TelemetryHandler['startInference' | 'startTool']>;

/** What `fail()` takes. The package does not export its type. */
export type InvocationError = Parameters<ReturnType<TelemetryHandler['startTool']>['fail']>[0];

export interface OperationOptions {
  kind?: SpanKind;
  attributes?: Attributes;
  parentContext?: Context;
  /** Describe this span, which somebody else ends, rather than start one. */
  span?: Span;
  /** Records how long the operation took, with these of its attributes and `error.type`. */
  duration?: { histogram: Histogram; attributes: readonly string[] };
}

export class Operation {
  readonly span: Span;
  private readonly context: Context;
  private readonly started = performance.now();
  private readonly attributes: Attributes = {};
  private ended = false;

  constructor(
    tracer: Tracer,
    name: string,
    private readonly options: OperationOptions = {}
  ) {
    const parent = options.parentContext ?? context.active();
    const attributes = defined(options.attributes ?? {});
    const { kind = SpanKind.CLIENT } = options;
    this.span = options.span ?? tracer.startSpan(name, { kind, attributes }, parent);
    if (options.span) this.span.setAttributes(attributes);
    this.context = trace.setSpan(parent, this.span);
    Object.assign(this.attributes, attributes);
  }

  setAttribute(key: string, value: AttributeValue | undefined): this {
    return this.setAttributes({ [key]: value });
  }

  setAttributes(attributes: Attributes): this {
    const values = defined(attributes);
    Object.assign(this.attributes, values);
    this.span.setAttributes(values);
    return this;
  }

  getContext(): Context {
    return this.context;
  }

  getDiag(): DiagLogger {
    return diag;
  }

  isEnded(): boolean {
    return this.ended;
  }

  withContext<T>(fn: () => T): T {
    return context.with(this.context, fn);
  }

  stop(): void {
    if (this.ended) return;
    this.ended = true;
    const { duration } = this.options;
    if (duration) {
      const attributes = Object.fromEntries(
        [...duration.attributes, ATTR_ERROR_TYPE]
          .filter((key) => this.attributes[key] !== undefined)
          .map((key) => [key, this.attributes[key]])
      );
      const seconds = (performance.now() - this.started) / 1000;
      duration.histogram.record(seconds, attributes, this.context);
    }
    if (!this.options.span) this.span.end();
  }

  fail({ exception, errorType, statusDescription }: InvocationError): void {
    if (this.ended) return;
    this.setAttribute(ATTR_ERROR_TYPE, errorType ?? errorTypeOf(exception));
    // The owner of a span we only describe sees the same error.
    if (!this.options.span) recordError(this.span, exception, statusDescription);
    this.stop();
  }
}

/** Say what went wrong in a span's status, and record it as an event. */
export function recordError(span: Span, exception?: Error, description?: string): void {
  if (exception) span.recordException(exception);
  const message = description ?? (exception?.message || undefined);
  span.setStatus({ code: SpanStatusCode.ERROR, message });
}

/** Describe whatever was thrown, which need not be an Error. */
export function failure(error: unknown): InvocationError {
  if (error instanceof Error) return { exception: error };
  const message = typeof error === 'string' ? error : (error as { message?: unknown })?.message;
  return typeof message === 'string' && message ? { statusDescription: message } : {};
}

/** The provider's own code if it gave one, as in the other SDKs, or else the error's name. */
export function errorTypeOf(
  error: (Error & { code?: unknown; type?: unknown }) | undefined
): string {
  if (!error) return '_OTHER';
  if (error.code != null && error.code !== '') return String(error.code);
  if (typeof error.type === 'string' && error.type) return error.type;
  return error.name && error.name !== 'Error' ? error.name : error.constructor.name || '_OTHER';
}

/** Leave out what is not known: the conventions have no attributes without a value. */
export function defined<T extends object>(values: T): T {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
  ) as T;
}
