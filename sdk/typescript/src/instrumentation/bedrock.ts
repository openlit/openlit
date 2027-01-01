/**
 * AWS: OpenTelemetry's instrumentation, with what was said to Bedrock's models.
 *
 * It covers every AWS client. For Bedrock it leaves content to log events, and for
 * `InvokeModel` it does not say what kind of call was made.
 */
import {
  createNoopMeter,
  type Attributes,
  type MeterProvider,
  type Span,
} from '@opentelemetry/api';
import {
  AwsInstrumentation,
  type AwsSdkRequestHookInformation,
  type AwsSdkResponseHookInformation,
} from '@opentelemetry/instrumentation-aws-sdk';
import {
  finishReason,
  inputMessages,
  outputMessage,
  text,
  toolCall,
  toolDefinitions,
} from '../chat';
import type { MessagePart } from '@opentelemetry/genai-util';
import { timeChunk } from '../native';
import { defined } from '../operation';
import { noteHourInCache } from '../pricing';
import {
  ATTR_GEN_AI_INPUT_MESSAGES,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_OUTPUT_MESSAGES,
  ATTR_GEN_AI_SYSTEM_INSTRUCTIONS,
  ATTR_GEN_AI_TOOL_DEFINITIONS,
  GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
} from '../semconv';
import { beforeEnd, holdEnd, markClosedEarly } from '../upstream';

const COMMANDS = /^(Converse|InvokeModel)/;

export default class BedrockInstrumentation extends AwsInstrumentation {
  constructor(config: object = {}) {
    super({ ...config, preRequestHook: recordRequest, responseHook: recordResponse });
  }

  /** Its metrics have names that are gone. Ours are recorded from the span. */
  override setMeterProvider(_: MeterProvider): void {
    super.setMeterProvider({ getMeter: createNoopMeter });
  }
}

function setContent(span: Span, values: Record<string, unknown>): void {
  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value) && value.length) attributes[key] = JSON.stringify(value);
  }
  span.setAttributes(attributes);
}

function recordRequest(span: Span, { request }: AwsSdkRequestHookInformation): void {
  const { commandName, commandInput: input } = request;
  if (request.serviceName !== 'Bedrock Runtime' && request.serviceName !== 'BedrockRuntime') return;
  if (!COMMANDS.test(commandName)) return;
  if (commandName.startsWith('Converse')) {
    setContent(span, {
      [ATTR_GEN_AI_SYSTEM_INSTRUCTIONS]: blockParts(input.system),
      [ATTR_GEN_AI_INPUT_MESSAGES]: (input.messages ?? []).map((message: any) => ({
        role: message.role,
        parts: blockParts(message.content),
      })),
      [ATTR_GEN_AI_TOOL_DEFINITIONS]: toolDefinitions(
        input.toolConfig?.tools?.map(({ toolSpec }: any) => ({
          ...toolSpec,
          parameters: toolSpec?.inputSchema?.json,
        }))
      ),
    });
    return;
  }
  const embeds = /embed/i.test(String(input.modelId));
  span.setAttribute(ATTR_GEN_AI_OPERATION_NAME, embeds ? 'embeddings' : 'chat');
  const body = parseBody(input.body);
  if (embeds || !body) return;
  setContent(span, {
    [ATTR_GEN_AI_SYSTEM_INSTRUCTIONS]: inputMessages(body.system).flatMap(({ parts }) => parts),
    [ATTR_GEN_AI_INPUT_MESSAGES]: inputMessages(body.messages ?? body.prompt ?? body.inputText),
    [ATTR_GEN_AI_TOOL_DEFINITIONS]: toolDefinitions(body.tools),
  });
}

function recordResponse(span: Span, { response }: AwsSdkResponseHookInformation): void {
  const { commandName } = response.request;
  if (commandName === 'Converse') {
    recordOutput(span, response.data.output?.message?.content, response.data);
  } else if (commandName === 'ConverseStream' && response.data.stream) {
    response.data.stream = observe(span, response.data.stream);
  } else if (commandName === 'InvokeModel') {
    const body = parseBody(response.data.body);
    addClaudeCache(span, body?.usage);
    // Anthropic's models answer with a list of blocks, the most used of these shapes.
    if (Array.isArray(body?.content)) {
      const parts = inputMessages([{ role: 'assistant', content: body.content }])[0]!.parts;
      setContent(span, {
        [ATTR_GEN_AI_OUTPUT_MESSAGES]: [outputMessage(parts, finishReason(body.stop_reason))],
      });
    }
  } else if (commandName === 'InvokeModelWithResponseStream') {
    // The instrumentation has put a promise here. This runs before the app gets its value.
    Promise.resolve(response.data).then(
      (data) => void (data?.body && (data.body = observeInvoke(span, data.body))),
      () => {}
    );
  }
}

/** Anthropic's models count cached tokens apart, and the instrumentation leaves them out. */
function addClaudeCache(span: Span, usage: any): void {
  addCached(span, usage?.input_tokens, {
    read: usage?.cache_read_input_tokens,
    written: usage?.cache_creation_input_tokens,
  });
  noteHourInCache(span, usage?.cache_creation?.ephemeral_1h_input_tokens);
}

/** Bedrock counts cached tokens apart, the conventions as part of the input. */
function addCached(
  span: Span,
  input: number | undefined,
  { read, written }: { read?: number; written?: number }
): void {
  if (!read && !written) return;
  span.setAttributes(
    defined({
      [ATTR_GEN_AI_USAGE_INPUT_TOKENS]: (input ?? 0) + (read ?? 0) + (written ?? 0),
      [ATTR_GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: read,
      [GEN_AI_USAGE_CACHE_WRITE_INPUT_TOKENS]: written,
    })
  );
}

/** The first event of Anthropic's models has the tokens of the request. */
async function* observeInvoke(span: Span, stream: AsyncIterable<any>): AsyncIterable<any> {
  for await (const event of stream) {
    const data = parseBody(event.chunk?.bytes);
    if (data?.type === 'message_start') addClaudeCache(span, data.message?.usage);
    yield event;
  }
}

function recordOutput(span: Span, content: unknown, { stopReason, usage }: any): void {
  setContent(span, {
    [ATTR_GEN_AI_OUTPUT_MESSAGES]: [outputMessage(blockParts(content), finishReason(stopReason))],
  });
  addCached(span, usage?.inputTokens, {
    read: usage?.cacheReadInputTokens,
    written: usage?.cacheWriteInputTokens,
  });
  const hour = usage?.cacheDetails?.find(({ ttl }: any) => ttl === '1h');
  noteHourInCache(span, hour?.inputTokens);
}

async function* observe(span: Span, stream: AsyncIterable<any>): AsyncIterable<any> {
  const blocks = new Map<number, any>();
  const end: { stopReason?: string; usage?: unknown } = {};
  const iterator = stream[Symbol.asyncIterator]();
  let done = false;
  // The instrumentation inside ends the span before we see how it went.
  const settle = holdEnd(span, () => true);
  beforeEnd(span, () => {
    if (blocks.size) recordOutput(span, [...blocks.values()], end);
  });
  try {
    for (;;) {
      const next = await iterator.next().catch((error) => {
        done = true;
        settle({ error });
        throw error;
      });
      if (next.done) {
        done = true;
        settle();
        return;
      }
      const { contentBlockStart: start, contentBlockDelta: delta, messageStop } = next.value;
      if (start?.start?.toolUse) {
        blocks.set(start.contentBlockIndex, { toolUse: { ...start.start.toolUse, input: '' } });
      }
      if (delta?.delta) addDelta(blocks, delta.contentBlockIndex, delta.delta);
      if (start?.start?.toolUse?.name || hasOutput(delta?.delta)) timeChunk(span);
      end.stopReason = messageStop?.stopReason ?? end.stopReason;
      end.usage = next.value.metadata?.usage ?? end.usage;
      yield next.value;
    }
  } finally {
    if (!done) {
      markClosedEarly(span);
      settle();
      await iterator.return?.();
    }
  }
}

const hasOutput = (delta: any) =>
  Boolean(
    delta?.text ||
    delta?.toolUse?.input ||
    delta?.reasoningContent?.text ||
    delta?.reasoningContent?.redactedContent
  );

function addDelta(blocks: Map<number, any>, index: number, delta: any): void {
  const block = blocks.get(index) ?? {};
  blocks.set(index, block);
  if (delta.text) block.text = (block.text ?? '') + delta.text;
  if (delta.toolUse && block.toolUse) block.toolUse.input += delta.toolUse.input ?? '';
  const reasoning = delta.reasoningContent?.text;
  if (reasoning) {
    block.reasoningContent ??= { reasoningText: { text: '' } };
    block.reasoningContent.reasoningText.text += reasoning;
  }
}

/** Convert Converse's content blocks, each an object with one key for its kind. */
function blockParts(blocks: unknown): MessagePart[] {
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block): MessagePart[] => {
    if (typeof block?.text === 'string') return [{ type: 'text', content: block.text }];
    const reasoning = text(block?.reasoningContent?.reasoningText?.text);
    if (reasoning) return [{ type: 'reasoning', content: reasoning }];
    if (block?.toolUse) {
      return [toolCall(block.toolUse.name, block.toolUse.input, block.toolUse.toolUseId)];
    }
    if (block?.toolResult) {
      const { toolUseId: id, content } = block.toolResult;
      const response = (content ?? []).map((item: any) => item.text ?? item.json ?? item);
      return [{ type: 'tool_call_response', id, response }];
    }
    const [kind] = Object.keys(block ?? {});
    if (kind === 'image' || kind === 'video' || kind === 'audio') {
      const mime_type = block[kind].format && `${kind}/${block[kind].format}`;
      return [defined({ type: 'blob', mime_type, modality: kind }) as MessagePart];
    }
    return kind ? [{ type: '_OTHER', type_original: kind }] : [];
  });
}

function parseBody(body: unknown): any {
  try {
    const json = typeof body === 'string' ? body : new TextDecoder().decode(body as Uint8Array);
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}
