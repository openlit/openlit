import { InstrumentationBase, InstrumentationNodeModuleDefinition, InstrumentationNodeModuleFile } from '@opentelemetry/instrumentation';
import { INSTRUMENTATION_PREFIX } from '../../constant';
import { context, createContextKey } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import Config from '../../config';
import S from '../../semantic-convention';
import { GnaniSpan, observeStream } from './speech';
import { evonEndpoint, traceEvon } from './chat';
import { isFrameworkLlmActive } from '../../helpers';
import { instrumentTimbre } from './tts';

const localBatch = createContextKey('openlit.gnani.local-batch');

type Call = (...args: any[]) => any;

export default class GnaniInstrumentation extends InstrumentationBase {
  private readonly endpoints = new WeakMap<object, URL>();

  constructor() {
    super(`${INSTRUMENTATION_PREFIX}/instrumentation-gnani`, '1.0.0', {});
  }

  protected init() {
    const speech = new InstrumentationNodeModuleDefinition('gnani-ai', ['>=0.2.2 <0.3'],
      (exports, version) => { this.patchModule(exports, version); return exports; },
      (exports) => {
        this._unwrap(exports, 'createGnani');
        this._unwrap(exports, 'Gnani');
      }, ['gnani-ai/node', 'gnani-ai/dist/node.cjs', 'gnani-ai/dist/node.mjs'].map(file =>
        new InstrumentationNodeModuleFile(file, ['>=0.2.2 <0.3'], (exports, version) => {
          this._wrap(exports, 'createLocalBatchJob', (create: Call) => async (options: any) => {
            if (!this.isEnabled()) return create(options);
            const endpoint = options.provider ? this.endpoints.get(options.provider) : new URL('https://api.vachana.ai');
            const span = new GnaniSpan(this.tracer, version, endpoint,
              'speech_to_text', options.config?.model, 'batch');
            try {
              // The helper can PUT directly to a presigned URL through its private client.
              const result = await span.active(() => context.with(
                suppressTracing(context.active().setValue(localBatch, true)), () => create(options)));
              span.set('gnani.batch.job.id', result.job_id);
              span.set('gnani.batch.status', result.status);
              span.finish();
              return result;
            } catch (error) { span.finish(error); throw error; }
          });
          return exports;
        }, exports => { this._unwrap(exports, 'createLocalBatchJob'); })));
    // Normally the shared OpenAI chat hook owns Evon. Keep it available when both other hooks are disabled.
    const chat = new InstrumentationNodeModuleDefinition('openai', ['>=4'], (exports, version) => {
      if (['openai', 'vllm'].every(name => Config.disabledInstrumentors.includes(name))) {
        const proto = exports.OpenAI?.Chat?.Completions?.prototype;
        const tracer = this.tracer;
        if (proto) this._wrap(proto, 'create', (call: Call) => function (this: any, ...args: any[]) {
          const endpoint = evonEndpoint(this);
          return endpoint && !isFrameworkLlmActive() ? traceEvon(tracer, version, endpoint, args[0], () => call.apply(this, args))
            : call.apply(this, args);
        });
      }
      return exports;
    }, exports => {
      if (['openai', 'vllm'].every(name => Config.disabledInstrumentors.includes(name)) && exports.OpenAI?.Chat?.Completions)
        this._unwrap(exports.OpenAI.Chat.Completions.prototype, 'create');
    });
    return [speech, chat];
  }

  public manualPatch(exports: any) {
    this.patchModule(exports);
  }

  private patchModule(exports: any, version?: string) {
    const instrument = (client: any, settings?: any) => {
      if (!client || this.endpoints.has(client)) return client;
      let endpoint: URL;
      try { endpoint = new URL(settings?.baseURL ?? 'https://api.vachana.ai'); } catch { return client; }
      this.endpoints.set(client, endpoint);
      const start = (model: string | undefined, transport: string, operation = 'speech_to_text') =>
        new GnaniSpan(this.tracer, version, endpoint, operation, model, transport);
      // Methods live on each instance. Let unreachable models and clients be collected.
      const wrap = (object: any, name: string, decorate: (call: Call) => Call) => {
        const original = object?.[name];
        if (typeof original !== 'function') return;
        const call = original.bind(object);
        const decorated = decorate(call);
        object[name] = (...args: any[]) => this.isEnabled() && !context.active().getValue(localBatch) ? decorated(...args) : call(...args);
      };

      for (const factory of ['transcription', 'transcriptionModel']) {
        wrap(client, factory, make => (model: string) => {
          const result = make(model);
          for (const method of ['doGenerate', 'doStream']) {
            wrap(result, method, call => async (input) => {
              const streaming = method === 'doStream';
              const span = start(model, streaming ? 'websocket' : 'rest');
              span.set('gen_ai.request.audio.language', input?.providerOptions?.gnani?.language_code ??
                (model === 'prisma-v3.0' ? 'indic-auto' : 'en-IN'));
              try {
                const response = await span.active(() => call(input));
                if (streaming) {
                  let seconds: number | undefined;
                  response.stream = observeStream<any>(response.stream, (part) => {
                    if (part.type === 'error') span.finish(new Error());
                    if (part.type === 'transcript-final') span.chunk();
                    if (part.type === 'finish') {
                      seconds = part.durationInSeconds;
                      span.set(S.GEN_AI_REQUEST_AUDIO_DURATION, seconds);
                      span.text(S.GEN_AI_OUTPUT_MESSAGES, 'assistant', part.text);
                    }
                  }, error => span.finish(error, seconds));
                } else {
                  span.set(S.GEN_AI_RESPONSE_ID, response.providerMetadata?.gnani?.requestId);
                  span.set(S.GEN_AI_RESPONSE_MODEL, response.response?.modelId);
                  span.text(S.GEN_AI_OUTPUT_MESSAGES, 'assistant', response.text);
                  span.finish();
                }
                return response;
              } catch (error) { span.finish(error); throw error; }
            });
          }
          return result;
        });
      }

      wrap(client.stt?.realtime, 'connect', connect => async (options) => {
        const span = start(options.model, 'websocket');
        let bytes = 0, sending = 0;
        const text: string[] = [];
        try {
          const session = await span.active(() => connect(options));
          const rate = session.connected?.config?.sample_rate ?? options.sampleRate ?? 16000;
          span.set(S.GEN_AI_RESPONSE_ID, session.connected?.request_id);
          span.set('gen_ai.request.audio.language', session.connected?.config?.language_code);
          const finish = (error?: unknown) => {
            span.text(S.GEN_AI_OUTPUT_MESSAGES, 'assistant', text.join(' '));
            const seconds = sending ? undefined : bytes / (2 * rate);
            span.set(S.GEN_AI_REQUEST_AUDIO_DURATION, seconds);
            span.finish(error, seconds);
          };
          wrap(session, 'sendAudio', send => async pcm => {
            sending++;
            try { await span.active(() => send(pcm)); bytes += pcm.byteLength; }
            catch (error) { finish(error ?? new Error()); throw error; }
            finally { sending--; }
          });
          session.events = observeStream<any>(session.events, event => {
            if (event.type === 'transcript') {
              span.chunk();
              if (Config.captureMessageContent && event.text) text.push(event.text);
            } else if (event.type === 'error') finish(new Error());
          }, finish);
          wrap(session, 'close', close => () => {
            try {
              const result = span.active(close);
              finish();
              return result;
            } catch (error) { finish(error ?? new Error()); throw error; }
          });
          return session;
        } catch (error) { span.finish(error); throw error; }
      });

      // Signed upload and download URLs are credentials, including their query strings.
      for (const method of ['upload', 'transcript']) {
        wrap(client.stt?.batch, method, call => (...args) =>
          context.with(suppressTracing(context.active()), () => call(...args)));
      }
      for (const method of ['create', 'createUpload', 'start', 'get', 'wait', 'cancel', 'files', 'list']) {
        wrap(client.stt?.batch, method, call => (...args) => {
          const submit = method === 'create' || method === 'createUpload';
          const span = start(args[0]?.config?.model, 'batch', submit ? 'speech_to_text' : `gnani.batch.${method}`);
          span.set('gen_ai.request.audio.language', args[0]?.config?.language_code);
          try {
            return span.active(() => call(...args)).then((response: any) => {
              span.set('gnani.batch.job.id', response?.job_id ?? (typeof args[0] === 'string' ? args[0] : undefined));
              span.set('gnani.batch.status', response?.status);
              span.finish();
              return response;
            }, (error: unknown) => { span.finish(error); throw error; });
          } catch (error) { span.finish(error); throw error; }
        });
      }
      instrumentTimbre(client, wrap, start);
      return client;
    };
    instrument(exports.gnani);
    this._wrap(exports, 'createGnani', (create: Call) => (...args: any[]) => instrument(create(...args), args[0]));
    this._wrap(exports, 'Gnani', (Constructor: any) => {
      function Gnani(this: any, ...args: any[]) {
        if (!new.target) return Constructor.apply(this, args);
        return instrument(Reflect.construct(Constructor, args, new.target), args[0]);
      }
      Object.setPrototypeOf(Gnani, Constructor);
      Gnani.prototype = Constructor.prototype;
      return Gnani;
    });
  }
}
