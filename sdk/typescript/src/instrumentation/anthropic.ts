/**
 * Anthropic: messages, until the client records itself.
 *
 * From 0.134 it does, but leaves out tools, some settings, and what a stream said
 * when the app reads the events itself. This adds them to the client's own span. OpenTelemetry has an
 * instrumentation for earlier versions, which does not record tokens or content yet.
 */
import { finishMessage, MessageReader, type MessageTarget } from '../anthropic';
import type { Span } from '@opentelemetry/api';
import { chatPatch, inputMessages, number, toolDefinitions } from '../chat';
import {
  defineIntegration,
  observeApiPromise,
  type LibraryModule,
  type Patch,
} from '../integration';
import { timeChunk } from '../native';
import { defined } from '../operation';
import { noteHourInCache } from '../pricing';
import {
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_REQUEST_TEMPERATURE,
  ATTR_GEN_AI_REQUEST_TOP_K,
  ATTR_GEN_AI_REQUEST_TOP_P,
  ATTR_GEN_AI_RESPONSE_FINISH_REASONS,
  ATTR_GEN_AI_RESPONSE_ID,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
} from '../semconv';
import { beforeEnd, captureSpan, holdEnd, isFailed, markClosedEarly } from '../upstream';

const MESSAGES = 'Messages.prototype';

/** The same class sends messages to Anthropic, Bedrock and Vertex AI. */
function provider(url: unknown): string {
  const host = URL.parse(String(url))?.hostname ?? '';
  if (/^[^/]*\bbedrock\b[^/]*\.(amazonaws\.com|api\.aws)$/.test(host)) return 'aws.bedrock';
  return /^([^/]+[.-])?aiplatform\.([^/]+\.)?googleapis\.com$/.test(host)
    ? 'gcp.vertex_ai'
    : 'anthropic';
}

const create: Patch = {
  on: MESSAGES,
  method: 'create',
  start: (call) => chatPatch('', '', provider(call.instance?._client?.baseURL)).start!(call),
  finish: finishMessage,
  stream: () => new MessageReader(),
};

/** Add the settings the client does not record. */
function addRequest(span: Span, params: any): void {
  const tools = toolDefinitions(params?.tools);
  const isToolResult = ({ type }: any) => type === 'tool_result';
  // The client puts what a tool said in a block, also when it is plain text.
  const messages: any[] = Array.isArray(params?.messages) ? params.messages : [];
  const answersTool = messages.some(
    ({ content }) => Array.isArray(content) && content.some(isToolResult)
  );
  span.setAttributes(
    defined({
      [ATTR_GEN_AI_INPUT_MESSAGES]: answersTool
        ? JSON.stringify(inputMessages(messages))
        : undefined,
      [ATTR_GEN_AI_REQUEST_TEMPERATURE]: number(params?.temperature),
      [ATTR_GEN_AI_REQUEST_TOP_K]: number(params?.top_k),
      [ATTR_GEN_AI_REQUEST_TOP_P]: number(params?.top_p),
      [ATTR_GEN_AI_TOOL_DEFINITIONS]: tools && JSON.stringify(tools),
    })
  );
}

/** Puts what a message says on the client's own span. */
function targetOf(span: Span): MessageTarget {
  return {
    setAttribute: (key, value) => span.setAttribute(key, value),
    // The processor takes these from the span.
    setMetricAttribute() {},
    setResponseId: (id) => span.setAttribute(ATTR_GEN_AI_RESPONSE_ID, id),
    setResponseModel: (model) => span.setAttribute(ATTR_GEN_AI_RESPONSE_MODEL, model),
    setFinishReasons: (reasons) => span.setAttribute(ATTR_GEN_AI_RESPONSE_FINISH_REASONS, reasons),
    setUsage: (usage) =>
      span.setAttributes(
        defined({
          [ATTR_GEN_AI_USAGE_INPUT_TOKENS]: usage.inputTokenCount,
          [ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]: usage.outputTokenCount,
          [ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: usage.cacheReadTokenCount || undefined,
          [GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS]: usage.cacheWriteTokenCount || undefined,
        })
      ),
    addOutputMessages: (messages) =>
      span.setAttribute(ATTR_GEN_AI_OUTPUT_MESSAGES, JSON.stringify(messages)),
  };
}

const complete: Patch = {
  on: MESSAGES,
  method: 'create',
  replace: (original) =>
    function (this: unknown, ...args: any[]) {
      const [result, span] = captureSpan(() => original.apply(this, args));
      if (!span) return result;
      addRequest(span, args[0]);
      if (typeof result?.parseResponse !== 'function') return result;
      const streamed = Boolean(args[0]?.stream);
      const settle = holdEnd(span, () => !streamed || isFailed(span));
      const fail = (error: unknown) => settle({ error });
      const done = (value: any) => {
        if (streamed) return observe(value, span, fail);
        noteHourInCache(span, value?.usage?.cache_creation?.ephemeral_1h_input_tokens);
        settle();
      };
      observeApiPromise(result, done, fail, () => {});
      return result;
    },
};

/** Put the message together while the app reads. The client ends the span after that. */
function observe(stream: any, span: Span, fail: (error: unknown) => void): void {
  const iterate = stream?.[Symbol.asyncIterator]?.bind(stream);
  if (!iterate) return;
  const reader = new MessageReader();
  let over = false;
  beforeEnd(span, () => {
    // The client ends the span before it closes a stream, and a stream before the span.
    const stopped = !over || stream.controller?.signal.aborted;
    if (stopped && !isFailed(span)) markClosedEarly(span);
    reader.finish(targetOf(span));
  });
  stream[Symbol.asyncIterator] = () => {
    const iterator = iterate();
    const next = iterator.next.bind(iterator);
    iterator.next = async (...args: any[]) => {
      try {
        const result = await next(...args);
        over = Boolean(result.done);
        if (reader.add(result.value)) timeChunk(span);
        return result;
      } catch (error) {
        fail(error);
        throw error;
      }
    };
    return iterator;
  };
}

const messages = (versions: string, patch: Patch): LibraryModule => ({
  name: '@anthropic-ai/sdk',
  versions: [versions],
  files: ['messages/messages', 'beta/messages/messages'].flatMap((file) =>
    ['js', 'mjs'].map((extension) => `resources/${file}.${extension}`)
  ),
  patches: [patch],
});

export default defineIntegration('anthropic', [
  messages('>=0.27.0 <0.134.0', create),
  messages('>=0.134.0', complete),
]);
