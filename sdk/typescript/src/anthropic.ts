/** Reads requests, responses and streams in the shape of Anthropic's Messages API. */
import type { OutputMessages } from '@opentelemetry/genai-util';
import {
  contentParts,
  finishReason,
  number,
  outputMessage,
  parseJson,
  setFinishReasons,
  setServiceTier,
  text,
  type Inference,
} from './chat';
import type { StreamReader } from './integration';
import { noteHourInCache } from './pricing';

/** What a message is recorded on: a model call of ours, or a span of the client's own. */
export interface MessageTarget {
  setResponseId(id: string): unknown;
  setResponseModel(model: string): unknown;
  setAttribute(key: string, value: string | number): unknown;
  setMetricAttribute(key: string, value: string): unknown;
  setFinishReasons(reasons: string[]): unknown;
  setUsage(usage: Parameters<Inference['setUsage']>[0]): unknown;
  addOutputMessages(messages: OutputMessages): unknown;
}

/** Puts a message back together from the events of a stream. */
export class MessageReader implements StreamReader<MessageTarget> {
  private readonly message: any = {};
  private readonly blocks: any[] = [];

  add(event: any): boolean {
    if (event?.type === 'message_start') Object.assign(this.message, event.message);
    if (event?.type === 'content_block_start')
      this.blocks[event.index] = { ...event.content_block };
    if (event?.type === 'content_block_delta') addDelta(this.blocks[event.index], event.delta);
    if (event?.type === 'message_delta') {
      this.message.stop_reason = event.delta?.stop_reason ?? this.message.stop_reason;
      const known = Object.entries(event.usage ?? {}).filter(([, value]) => value != null);
      this.message.usage = { ...this.message.usage, ...Object.fromEntries(known) };
    }
    const { text: said, thinking, partial_json: json } = event?.delta ?? {};
    // A start is empty but for the name of a tool, or thinking that is encrypted.
    const { name, data, text: first } = event?.content_block ?? {};
    return Boolean(said || thinking || json || name || data || first);
  }

  finish(target: MessageTarget): void {
    finishMessage(target, { ...this.message, content: this.blocks.filter(Boolean) });
  }
}

export function finishMessage(invocation: MessageTarget, message: any): void {
  if (text(message?.id)) invocation.setResponseId(message.id);
  if (text(message?.model)) invocation.setResponseModel(message.model);
  const { usage } = message ?? {};
  if (text(usage?.service_tier)) setServiceTier(invocation, usage.service_tier);
  const [plain, read, write] = [
    number(usage?.input_tokens),
    number(usage?.cache_read_input_tokens),
    number(usage?.cache_creation_input_tokens),
  ];
  invocation.setUsage({
    // Anthropic counts cached tokens apart. The conventions want them included.
    inputTokenCount: plain === undefined ? undefined : plain + (read ?? 0) + (write ?? 0),
    outputTokenCount: number(usage?.output_tokens),
    cacheReadTokenCount: read,
    cacheWriteTokenCount: write,
  });
  noteHourInCache(invocation, usage?.cache_creation?.ephemeral_1h_input_tokens);
  const reason = finishReason(message?.stop_reason);
  setFinishReasons(invocation, [reason]);
  const parts = contentParts(message?.content);
  if (parts.length) invocation.addOutputMessages([outputMessage(parts, reason)]);
}

function addDelta(block: any, delta: any): void {
  if (!block) return;
  if (delta?.text) block.text += delta.text;
  if (delta?.thinking) block.thinking += delta.thinking;
  if (delta?.partial_json) {
    block.json = (block.json ?? '') + delta.partial_json;
    block.input = parseJson(block.json);
  }
}
