import { Tracer } from '@opentelemetry/api';
import Config from '../../config';
import Helper from '../../helpers';
import S from '../../semantic-convention';
import { GnaniSpan } from './speech';

export function evonEndpoint(resource: any): URL | undefined {
  const value = resource?._client?.baseURL ?? resource?.baseURL;
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.hostname === 'api.vachana.ai') return url;
  } catch { /* Other OpenAI-compatible servers keep their existing instrumentation. */ }
}

export function traceEvon(tracer: Tracer, version: string | undefined, endpoint: URL, input: any, invoke: () => any) {
  const span = new GnaniSpan(tracer, version, endpoint, 'chat', input.model, input.stream ? 'sse' : 'rest');
  span.set(S.GEN_AI_REQUEST_REASONING_EFFORT, input.reasoning_effort);
  span.set(S.GEN_AI_REQUEST_TEMPERATURE, input.temperature);
  span.set(S.GEN_AI_REQUEST_TOP_P, input.top_p);
  span.set(S.GEN_AI_REQUEST_MAX_TOKENS, input.max_tokens);
  const capture = Config.captureMessageContent;
  const messages = (key: string, json: string) => {
    const limit = Config.maxContentLength;
    if (limit && limit > 0) {
      const entries = JSON.parse(json);
      for (const msg of entries) for (const part of msg.parts ?? []) {
        if (typeof part.content === 'string' && part.content.length > limit) part.content = part.content.slice(0, limit) + '...';
      }
      span.set(key, JSON.stringify(entries));
    } else span.set(key, json);
  };
  if (capture && Array.isArray(input.messages)) messages(S.GEN_AI_INPUT_MESSAGES, Helper.buildInputMessages(input.messages));
  const text: string[] = [];
  const tools = new Map<string, { id?: string, function: { name: string, arguments: string } }>();
  let reason: string | undefined, cost: number | undefined, finished = false;
  const observe = (part: any) => {
    span.set(S.GEN_AI_RESPONSE_ID, part?.id);
    span.set(S.GEN_AI_RESPONSE_MODEL, part?.model);
    const usage = part?.usage;
    if (usage) {
      span.set(S.GEN_AI_USAGE_INPUT_TOKENS, usage.prompt_tokens);
      span.set(S.GEN_AI_USAGE_OUTPUT_TOKENS, usage.completion_tokens);
      span.set(S.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, usage.prompt_tokens_details?.cached_tokens);
      span.set(S.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS, usage.completion_tokens_details?.reasoning_tokens);
      const rate = Config.pricingInfo?.chat?.[input.model] as Record<string, unknown> | undefined;
      if ([usage.prompt_tokens, usage.completion_tokens, rate?.promptPrice, rate?.completionPrice, rate?.cacheReadPrice ?? 0].every(
        x => typeof x === 'number' && Number.isFinite(x) && x >= 0)) {
        cost = Helper.getChatModelCost(input.model, Config.pricingInfo, usage.prompt_tokens, usage.completion_tokens,
          usage.prompt_tokens_details?.cached_tokens, 0, true);
      }
    }
    for (const choice of part?.choices ?? []) {
      const message = choice.delta ?? choice.message;
      if (!message) continue;
      if (input.stream) span.chunk();
      if (choice.finish_reason) {
        reason = choice.finish_reason;
        span.set(S.GEN_AI_RESPONSE_FINISH_REASON, [choice.finish_reason]);
      }
      if (capture && message.content) text.push(message.content);
      (message.tool_calls ?? []).forEach((tool: any, index: number) => {
        const key = choice.index + '/' + (tool.index ?? index);
        const item = tools.get(key) ?? { function: { name: '', arguments: '' } };
        if (capture) {
          if (tool.id) item.id = tool.id;
          item.function.name += tool.function?.name ?? '';
          item.function.arguments += tool.function?.arguments ?? '';
        }
        tools.set(key, item);
      });
    }
  };
  const finish = (error?: unknown) => {
    if (finished) return;
    finished = true;
    if (tools.size) span.set('gnani.response.tool_calls', tools.size);
    if (capture && (text.length || tools.size)) {
      messages(S.GEN_AI_OUTPUT_MESSAGES, Helper.buildOutputMessages(text.join(''), reason ?? '', [...tools.values()]));
    }
    span.finish(error, undefined, cost);
  };
  let observed = false;
  const result = (data: any) => {
    if (observed) return data;
    observed = true;
    if (!input.stream || typeof data?.[Symbol.asyncIterator] !== 'function') {
      observe(data); finish(); return data;
    }
    // Native tee() and Symbol.asyncIterator both use the same iterator factory.
    const key = typeof data.iterator === 'function' ? 'iterator' : Symbol.asyncIterator;
    const iterate = data[key].bind(data);
    let reading = false;
    const abort = () => { if (!reading) finish(); };
    data.controller?.signal.addEventListener('abort', abort, { once: true });
    if (data.controller?.signal.aborted) finish();
    data[key] = async function* () {
      const iterator = iterate();
      try {
        while (true) {
          reading = true;
          const step = await iterator.next();
          reading = false;
          if (step.done) return;
          observe(step.value);
          yield step.value;
        }
      } catch (error) { finish(error); throw error; }
      finally {
        reading = false;
        data.controller?.signal.removeEventListener('abort', abort);
        try { await iterator.return?.(); } finally { finish(); }
      }
    };
    return data;
  };
  const failed = (error: unknown): never => { finish(error); throw error; };
  try {
    const pending = span.active(invoke);
    // APIPromise parses lazily. Observing it eagerly would consume a caller's raw body.
    if (typeof pending.asResponse !== 'function') return pending.then(result, failed);
    const parsed = () => pending.then(result, failed);
    return new Proxy(pending, {
      get(target, prop) {
        if (prop === 'then' || prop === 'catch' || prop === 'finally') return (...args: any[]) => parsed()[prop](...args);
        if (prop === '_thenUnwrap') return (transform: (data: any, props: any) => any) => {
          const next = target._thenUnwrap((data: any, props: any) => transform(result(data), props));
          // Structured chat helpers delegate here. Only observe status until the caller parses the body.
          next.asResponse().catch((error: unknown) => finish(error));
          return next;
        };
        if (prop === 'asResponse') return () => target.asResponse().then((response: any) => { finish(); return response; }, failed);
        if (prop === 'withResponse') return () => target.withResponse().then((value: any) => { result(value.data); return value; }, failed);
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  } catch (error) { return failed(error); }
}
