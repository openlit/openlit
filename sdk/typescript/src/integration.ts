/**
 * The shared base for the instrumentations OpenTelemetry does not have yet.
 *
 * An integration is a list of patches. Each names a library method, says how to
 * start its span and what to read from the result. Everything else happens here,
 * once: promises, streams, errors, and never breaking the app.
 */
import {
  context,
  createContextKey,
  type Attributes,
  type Histogram,
  type MeterProvider,
  type TracerProvider,
} from '@opentelemetry/api';
import { isTracingSuppressed } from '@opentelemetry/core';
import { TelemetryHandler } from '@opentelemetry/genai-util';
import {
  InstrumentationBase,
  InstrumentationNodeModuleDefinition,
  InstrumentationNodeModuleFile,
  type InstrumentationConfig,
} from '@opentelemetry/instrumentation';
import { hookRequire } from './loader';
import { failure, Operation, type Invocation, type OperationOptions } from './operation';
import { version } from './version';

/** One call of a patched method. */
export interface Call<T = any> {
  handler: TelemetryHandler;
  /** What the method was called on. */
  instance: T;
  args: any[];
  /** The first argument, which is where most libraries take their options. */
  params: any;
  config: IntegrationConfig;
  /**
   * Start an operation that is neither a model call, an agent nor a tool. Gives
   * undefined inside another one of the same library, whose span already covers it.
   */
  operation(options: CallOperation): Operation | undefined;
  /** Patch an object whose class the library keeps to itself. */
  patch(object: unknown, patches: Patch[]): void;
  /** Record a function that is not a method, such as a callback the app gave. */
  wrap<T extends (...args: any[]) => any>(
    fn: T,
    patch: Pick<Patch, 'start' | 'finish' | 'fail'>
  ): T;
}

export interface CallOperation extends Omit<OperationOptions, 'duration'> {
  name: string;
  attributes: Attributes;
  /** Start it even inside another one of the same library. */
  nested?: boolean;
  duration?: { name: string; description: string; buckets: number[]; attributes: string[] };
}

/** Collects a stream's chunks, then puts the result on the invocation. */
export interface StreamReader<I = any> {
  /** Gives false for a chunk that brings no new output, such as a start, an end or usage. */
  add(chunk: any): unknown;
  finish(invocation: I): void;
}

export interface Patch<I = any> {
  /** The object that has the method, as a path into the module: `Chat.prototype`. */
  on: string | ((exports: any) => object | undefined);
  method: string | string[];
  /** Start recording. Give undefined to leave a call alone. */
  start?(call: Call): I | undefined;
  /** For a method that only makes an object, or a promise of one: what to patch on it. */
  returns?(call: Call): Patch[];
  /** Read the result. */
  finish?(invocation: I, result: any, call: Call): void;
  /** Read a result that is a stream. */
  stream?(call: Call, invocation: I): StreamReader<I>;
  /** Watch a result that is neither a value nor a promise of one. */
  observe?(
    result: any,
    invocation: I,
    done: (value: unknown) => void,
    fail: (error: unknown) => void
  ): void;
  /** Replace the method, when there is no call of ours to record. */
  replace?(original: (...args: any[]) => any): (...args: any[]) => any;
  /** Tell an error that is how a library ends a step from one that means it failed. */
  isExpected?(error: unknown): boolean;
  /** Record an error that says more than its class. */
  fail?(invocation: I, error: unknown): void;
  /** Change the arguments, such as to pass the trace on. */
  prepare?(invocation: I, call: Call): void;
}

export interface LibraryModule {
  name: string;
  versions?: string[];
  /** Files inside the package to patch, instead of what it exports. */
  files?: string[];
  /** The package has no main file, which the usual hook for `require` cannot handle. */
  withoutMain?: boolean;
  patches: Patch[];
}

export interface IntegrationConfig extends InstrumentationConfig {
  captureContent?: 'no_content' | 'span_only';
  captureDbParameters?: boolean;
}

export type IntegrationClass = new (config?: IntegrationConfig) => Integration;

/** Make an instrumentation from the modules of a library and what to patch in them. */
export function defineIntegration(name: string, modules: LibraryModule[]): IntegrationClass {
  return class extends Integration {
    constructor(config: IntegrationConfig = {}) {
      super(name, modules, config);
    }
  };
}

const ANY_VERSION = ['*', '>=0.0.0'];

export class Integration extends InstrumentationBase<IntegrationConfig> {
  private handler?: TelemetryHandler;
  private providers: { tracerProvider?: TracerProvider; meterProvider?: MeterProvider } = {};
  private readonly modules: LibraryModule[];

  constructor(name: string, modules: LibraryModule[], config: IntegrationConfig) {
    // The base class asks for the modules before this constructor can set them.
    super(`openlit.instrumentation.${name}`, version, { ...config, enabled: false });
    this.modules = modules;
    const internals = this as unknown as { _modules: InstrumentationNodeModuleDefinition[] };
    internals._modules = modules.map((library) => this.define(library));
    for (const library of modules) if (library.withoutMain) this.hookFiles(library);
    if (config.enabled !== false) this.enable();
  }

  private hookFiles({ name, files = [], patches }: LibraryModule): void {
    // The hook knows files by their path without these.
    const paths = files.map((file) => `${name}/${file.replace(/(\/index)?\.js$/, '')}`);
    hookRequire(paths, (exports) => this.apply(exports, patches));
  }

  protected override init(): void {}

  override setTracerProvider(tracerProvider: TracerProvider): void {
    super.setTracerProvider(tracerProvider);
    this.providers = { ...this.providers, tracerProvider };
    this.handler = undefined;
  }

  override setMeterProvider(meterProvider: MeterProvider): void {
    super.setMeterProvider(meterProvider);
    this.providers = { ...this.providers, meterProvider };
    this.handler = undefined;
  }

  /** Patch a module the hooks did not see. */
  patchModule(exports: unknown): void {
    for (const { patches } of this.modules) this.apply(exports, patches);
  }

  private define({ name, versions = ANY_VERSION, files, patches }: LibraryModule) {
    const patch = (exports: unknown) => this.apply(exports, patches);
    // Wrapped methods stay wrapped: they check whether the instrumentation is on.
    const unpatch = () => {};
    const definition = files
      ? new InstrumentationNodeModuleDefinition(
          name,
          versions,
          undefined,
          undefined,
          files.map((file) => {
            return new InstrumentationNodeModuleFile(`${name}/${file}`, versions, patch, unpatch);
          })
        )
      : new InstrumentationNodeModuleDefinition(name, versions, patch, unpatch);
    return Object.assign(definition, { includePrerelease: true });
  }

  private startOperation({
    name,
    duration,
    nested,
    ...options
  }: CallOperation): Operation | undefined {
    if (!nested && context.active().getValue(LIBRARY) === this.instrumentationName)
      return undefined;
    const parent = options.parentContext ?? context.active();
    return new Operation(this.tracer, name, {
      ...options,
      parentContext: parent.setValue(LIBRARY, this.instrumentationName),
      duration: duration && {
        histogram: this.histogram(duration.name, duration.description, duration.buckets),
        attributes: duration.attributes,
      },
    });
  }

  private histogram(name: string, description: string, buckets: number[]): Histogram {
    // The meter gives back the same histogram for the same name.
    return this.meter.createHistogram(name, {
      description,
      unit: 's',
      advice: { explicitBucketBoundaries: buckets },
    });
  }

  private getHandler(): TelemetryHandler {
    return (this.handler ??= new TelemetryHandler({
      instrumentationName: this.instrumentationName,
      instrumentationVersion: this.instrumentationVersion,
      ...this.providers,
      diag: this._diag,
      config: this.getConfig(),
    }));
  }

  private apply(exports: any, patches: Patch[]): any {
    let result = exports;
    for (const patch of patches) {
      const target =
        typeof patch.on === 'function' ? patch.on(exports) : resolve(exports, patch.on);
      if (!target) {
        this._diag.debug(`${String(patch.on)} is not in this version`);
        continue;
      }
      for (const method of [patch.method].flat()) {
        const original = (target as any)[method];
        if (typeof original !== 'function' || WRAPPED in original) continue;
        const wrapped = patch.replace
          ? mark(patch.replace(original), original)
          : this.wrapMethod(original, patch);
        if (!define(ownerOf(target, method), method, wrapped) && target === exports) {
          // A module object that cannot be changed. The caller gets a copy instead.
          if (result === exports) result = { ...exports };
          result[method] = wrapped;
        }
      }
    }
    return result;
  }

  private wrapMethod(original: (...args: any[]) => unknown, patch: Patch) {
    const integration = this;
    const wrapped = function (this: unknown, ...args: any[]): unknown {
      if (!integration.isEnabled() || isTracingSuppressed(context.active())) {
        return original.apply(this, args);
      }
      const call: Call = {
        handler: integration.getHandler(),
        instance: this,
        args,
        params: args[0] ?? {},
        config: integration.getConfig(),
        operation: (options) => integration.startOperation(options),
        patch: (object, patches) => void integration.apply(object, patches),
        wrap: (fn, given) =>
          (WRAPPED in fn
            ? fn
            : integration.wrapMethod(fn, { on: '', method: '', ...given })) as typeof fn,
      };
      if (patch.returns) {
        const made: any = original.apply(this, args);
        const patchIt = (object: unknown) => {
          integration.safely(() => integration.apply(object, patch.returns!(call)));
          return object;
        };
        return typeof made?.then === 'function' ? made.then(patchIt) : patchIt(made);
      }
      const invocation = integration.safely(() => patch.start?.(call));
      if (!invocation) return original.apply(this, args);
      integration.safely(() => patch.prepare?.(invocation, call));
      let result: unknown;
      try {
        result = invocation.withContext(() => original.apply(this, call.args));
      } catch (error) {
        integration.fail(invocation, error, patch);
        throw error;
      }
      integration.safely(() => integration.observe(result, invocation, patch, call));
      return result;
    };
    return mark(wrapped, original);
  }

  /** Watch for the result. The app always gets the object the library returned. */
  private observe(result: any, invocation: Invocation, patch: Patch, call: Call): void {
    const done = (value: unknown) => this.finish(value, invocation, patch, call);
    const fail = (error: unknown) => this.fail(invocation, error, patch);
    if (patch.observe) {
      patch.observe(result, invocation, done, fail);
    } else if (isApiPromise(result)) {
      observeApiPromise(result, done, fail, () => invocation.stop());
    } else if (typeof result?.then === 'function') {
      // Ours is the first handler, so a stream is wrapped before the app reads it.
      result.then(done, fail);
    } else {
      done(result);
    }
  }

  private finish(value: any, invocation: Invocation, patch: Patch, call: Call): void {
    const reader = patch.stream && isStream(value) ? patch.stream(call, invocation) : undefined;
    if (reader) {
      this.safely(() => {
        const timed = timeOutput(invocation);
        call.handler.wrapAsyncStream(value, {
          invocation: timed.invocation as any,
          onChunk: (chunk) => timed.see(reader.add(chunk) !== false),
          onEnd: () => reader.finish(invocation),
          onError: (error) => {
            reader.finish(invocation);
            if (patch.isExpected?.(error)) invocation.stop();
          },
        });
        if (value instanceof ReadableStream) readByIterator(value);
      });
      return;
    }
    this.safely(() => patch.finish?.(invocation, value, call));
    invocation.stop();
  }

  private fail(invocation: Invocation, error: unknown, patch: Patch): void {
    if (patch.isExpected?.(error)) return invocation.stop();
    if (patch.fail) patch.fail(invocation, error);
    else invocation.fail(failure(error));
  }

  /** Recording must never break the app, whatever a library changes. */
  private safely<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      this._diag.error('could not record a call', error);
      return undefined;
    }
  }
}

const WRAPPED = Symbol.for('openlit.wrapped');
const LIBRARY = createContextKey('openlit.library');

/** Time only the chunks of a stream that carry output, as the conventions want. */
function timeOutput(invocation: Invocation) {
  let hasOutput = false;
  const timed = new Proxy(invocation, {
    get(target: any, name) {
      if (name === 'recordStreamChunk' && !hasOutput) return () => target;
      const value = target[name];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { invocation: timed, see: (output: boolean) => void (hasOutput = output) };
}

/** Make a wrapper look like what it wraps, so that nothing wraps it twice. */
function mark<T extends object>(wrapped: T, original: object): T {
  // Libraries read these: `length` for optional arguments, statics on factories.
  Object.defineProperties(wrapped, Object.getOwnPropertyDescriptors(original));
  return Object.defineProperty(wrapped, WRAPPED, { value: original });
}

/**
 * Find the class that has a method, which can be one the target extends. Libraries
 * make objects of either.
 */
function ownerOf(target: object, method: string): object {
  let owner = target;
  while (!Object.hasOwn(owner, method)) owner = Object.getPrototypeOf(owner);
  return owner;
}

/** Follow a path through a module, whose exports may be under `default`. */
function resolve(exports: any, path: string): object | undefined {
  if (!path) return exports;
  for (const root of [exports, exports?.default]) {
    const found = path.split('.').reduce((value, name) => value?.[name], root);
    if (found) return found;
  }
  return undefined;
}

function define(target: object, name: string, value: unknown): boolean {
  try {
    Object.defineProperty(target, name, {
      value,
      configurable: true,
      writable: true,
      enumerable: Object.prototype.propertyIsEnumerable.call(target, name),
    });
    return true;
  } catch {
    return false;
  }
}

/** Send every way of reading a web stream through its iterator, which is recorded. */
function readByIterator(stream: ReadableStream): void {
  for (const name of ['getReader', 'pipeThrough', 'pipeTo', 'tee'] as const) {
    define(stream, name, (...args: unknown[]) => {
      const recorded = (ReadableStream as any).from(stream);
      return recorded[name](...args);
    });
  }
}

function isStream(value: any): value is AsyncIterable<unknown> {
  return typeof value?.[Symbol.asyncIterator] === 'function';
}

/** The promise of clients generated by Stainless, which only read a response once asked. */
interface ApiPromise extends Promise<unknown> {
  responsePromise: Promise<unknown>;
  parseResponse(...args: unknown[]): unknown;
  asResponse(): Promise<unknown>;
}

function isApiPromise(value: any): value is ApiPromise {
  return typeof value?.parseResponse === 'function' && value.responsePromise instanceof Promise;
}

/**
 * Clients also make a promise out of another, such as for `parse()`. OpenAI's leaves
 * out the first one's `parseResponse` then, so see what it hands to the next.
 */
export function observeDerived(
  promise: any,
  done: (value: unknown) => void,
  fail: (error: unknown) => void
): void {
  if (!Object.hasOwn(promise, '_thenUnwrap')) return;
  const unwrap = promise._thenUnwrap;
  promise._thenUnwrap = (transform: (...args: unknown[]) => unknown) => {
    const derived = unwrap((value: unknown, ...rest: unknown[]) => {
      done(value);
      return transform(value, ...rest);
    });
    const parse = derived.parseResponse;
    derived.parseResponse = function (...args: unknown[]) {
      const result = Promise.resolve(parse.apply(this, args));
      result.catch(fail);
      return result;
    };
    return derived;
  };
}

/** See the parsed response of a promise that the app has yet to await. */
export function observeApiPromise(
  promise: ApiPromise,
  done: (value: unknown) => void,
  fail: (error: unknown) => void,
  stop: () => void
): void {
  promise.responsePromise.catch(fail);
  const parse = promise.parseResponse;
  let parsing = false;
  promise.parseResponse = function (...args) {
    parsing = true;
    const result = Promise.resolve(parse.apply(this, args));
    result.then(done, fail);
    return result;
  };
  // Lists of OpenAI's client leave the work to another promise, which is hidden.
  const readers = ['then', 'catch', 'finally', 'withResponse'] as const;
  if (Object.hasOwn(promise, 'then')) {
    const then = promise.then as Promise<unknown>['then'];
    for (const name of readers) {
      const read = (promise as any)[name];
      (promise as any)[name] = (...args: unknown[]) => {
        if (!parsing) {
          parsing = true;
          void then(done, fail);
        }
        return read(...args);
      };
    }
  }
  // An app that asks for the raw response reads the body itself.
  const { asResponse } = promise;
  promise.asResponse = function () {
    const response = asResponse.call(this);
    response.then(
      () => setImmediate(() => parsing || stop()),
      () => {}
    );
    return response;
  };
}
