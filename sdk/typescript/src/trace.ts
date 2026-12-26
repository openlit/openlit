/** Manual tracing for your own functions. */
import {
  context,
  SpanStatusCode,
  trace as otel,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';
import { ATTR_CODE_FUNCTION_NAME, ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';
import { OPENLIT_FUNCTION_ARGS, OPENLIT_FUNCTION_RESULT } from './semconv';

/** The span opened by `startTrace`. */
export class TracedSpan {
  constructor(private readonly span: Span) {}

  /** Record what the block produced. */
  setResult(result: unknown): void {
    setValue(this.span, OPENLIT_FUNCTION_RESULT, result);
  }

  /** Add your own attributes to the span. */
  setMetadata(metadata: Attributes): void {
    this.span.setAttributes(metadata);
  }
}

/**
 * Record a block of code as a span. Calls made inside it appear beneath it.
 *
 * @example
 * const answer = await openlit.startTrace('answer', async (span) => {
 *   const result = await agent.run(question);
 *   span.setResult(result);
 *   return result;
 * });
 */
export function startTrace<T>(name: string, fn: (span: TracedSpan) => T): T {
  return run(name, (span) => fn(new TracedSpan(span)));
}

/**
 * Wrap a function, to record each call as a span with what went in and came out.
 *
 * @example
 * const search = openlit.trace(async function search(query: string) { ... });
 */
export function trace<A extends unknown[], T>(
  fn: (...args: A) => T,
  name: string = fn.name || 'anonymous'
): (...args: A) => T {
  return function (this: unknown, ...args: A): T {
    return run(name, (span) => {
      if (fn.name) span.setAttribute(ATTR_CODE_FUNCTION_NAME, fn.name);
      setValue(span, OPENLIT_FUNCTION_ARGS, args);
      const result = fn.apply(this, args);
      if (isGenerator(result)) return result;
      return settle(result, (value) => setValue(span, OPENLIT_FUNCTION_RESULT, value));
    });
  };
}

function run<T>(name: string, fn: (span: Span) => T): T {
  return otel.getTracer('openlit').startActiveSpan(name, (span) => {
    const ctx = context.active();
    const fail = (error: unknown) => {
      if (error instanceof Error) span.recordException(error);
      span.setAttribute(ATTR_ERROR_TYPE, error instanceof Error ? error.name : '_OTHER');
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: error instanceof Error ? error.message : asText(error),
      });
      span.end();
    };
    try {
      const result = fn(span);
      if (isGenerator(result)) return watch(result, ctx, () => span.end(), fail);
      return settle(result, () => span.end(), fail);
    } catch (error) {
      fail(error);
      throw error;
    }
  });
}

type AnyGenerator = Generator | AsyncGenerator;

/** A generator has done nothing yet when its function returns. */
function isGenerator(value: unknown): value is AnyGenerator {
  return /^\[object (Async)?Generator\]$/.test(Object.prototype.toString.call(value));
}

/** Run each step of a generator inside its span, and end that with the last one. */
function watch<T extends AnyGenerator>(
  generator: T,
  ctx: Context,
  done: () => void,
  fail: (error: unknown) => void
): T {
  let ended = false;
  const once = (end: () => void) => {
    if (!ended) end();
    ended = true;
  };
  const see = (step: unknown) => {
    if ((step as IteratorResult<unknown>).done) once(done);
  };
  for (const name of ['next', 'return', 'throw'] as const) {
    const original: (...args: any[]) => unknown = generator[name];
    (generator as any)[name] = function (...args: unknown[]) {
      try {
        const step = context.with(ctx, () => original.apply(this, args));
        return settle(step, see, (error) => once(() => fail(error)));
      } catch (error) {
        once(() => fail(error));
        throw error;
      }
    };
  }
  return generator;
}

/** Look at a result now, or once it is there. The app gets it unchanged. */
function settle<T>(result: T, done: (value: unknown) => void, fail?: (error: unknown) => void): T {
  if (typeof (result as Promise<unknown> | undefined)?.then === 'function') {
    (result as Promise<unknown>).then(done, fail ?? (() => {}));
  } else {
    done(result);
  }
  return result;
}

function setValue(span: Span, key: string, value: unknown): void {
  if (value === undefined || !span.isRecording()) return;
  const text = asText(value);
  if (text !== undefined) span.setAttribute(key, text);
}

/** What the app passes around may not have a form as text, and may even throw. */
function asText(value: unknown): string | undefined {
  for (const convert of [JSON.stringify, String]) {
    try {
      const text = typeof value === 'string' ? value : convert(value);
      if (typeof text === 'string') return text;
    } catch {
      // Circular, or holds something there is no form for.
    }
  }
  return undefined;
}
