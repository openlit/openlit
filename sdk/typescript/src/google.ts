/** Reads requests and responses in the shape Google's libraries share. */
import type { InputMessages, MessagePart } from '@opentelemetry/genai-util';
import {
  finishReason,
  number,
  outputMessage,
  requestOptions,
  setFinishReasons,
  setTools,
  text,
  toolCall,
  type Inference,
} from './chat';
import type { Call, StreamReader } from './integration';
import { defined } from './operation';
import { ATTR_GEN_AI_OUTPUT_TYPE } from './semconv';

const FINISH_REASONS: Record<string, string> = {
  safety: 'content_filter',
  prohibited_content: 'content_filter',
  blocklist: 'content_filter',
  spii: 'content_filter',
};

function parts(content: any): MessagePart[] {
  if (typeof content === 'string') return [{ type: 'text', content }];
  const list: any[] = Array.isArray(content) ? content : (content?.parts ?? [content]);
  return list.flatMap((part): MessagePart[] => {
    if (typeof part === 'string') return [{ type: 'text', content: part }];
    if (typeof part?.text === 'string') {
      return part.text ? [{ type: part.thought ? 'reasoning' : 'text', content: part.text }] : [];
    }
    const { functionCall, functionResponse, inlineData, fileData } = part ?? {};
    if (functionCall) return [toolCall(functionCall.name, functionCall.args, functionCall.id)];
    if (functionResponse) {
      const { id, response } = functionResponse;
      return [defined({ type: 'tool_call_response', id: text(id), response: response ?? null })];
    }
    const mime_type = text(inlineData?.mimeType ?? fileData?.mimeType);
    const modality = mime_type?.split('/')[0] ?? 'document';
    if (inlineData) {
      const content = text(inlineData.data);
      return [defined({ type: 'blob', mime_type, modality, content }) as unknown as MessagePart];
    }
    if (fileData?.fileUri) {
      return [defined({ type: 'uri', mime_type, modality, uri: String(fileData.fileUri) })];
    }
    return [];
  });
}

/** Convert a request's contents: a text, a message, or a list of either. */
function messages(contents: any): InputMessages {
  const list: any[] = Array.isArray(contents) ? contents : [contents];
  if (list.some((item) => item?.parts)) {
    return list.map((item) => ({
      role: item?.role === 'model' ? 'assistant' : (text(item?.role) ?? 'user'),
      parts: parts(item),
    }));
  }
  return contents == null ? [] : [{ role: 'user', parts: parts(list) }];
}

interface Request {
  provider: string;
  model: unknown;
  contents: unknown;
  /** Settings, tools and system instruction, wherever a library puts them. */
  config?: any;
  server?: { serverAddress?: string; serverPort?: number };
  streaming?: boolean;
}

const outputType = (mime: unknown) =>
  mime === 'application/json' ? 'json' : mime === 'text/plain' ? 'text' : undefined;

/** Spell types as JSON Schema does. Google's client has them in capitals. */
function jsonSchema(value: any): any {
  if (Array.isArray(value)) return value.map(jsonSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === 'type' && typeof item === 'string' && /^[A-Z]+$/.test(item)
        ? item.toLowerCase()
        : jsonSchema(item),
    ])
  );
}

export const modelName = (model: unknown) => text(model)?.replace(/^.*models\//, '');

export function startGenerate(call: Call, request: Request): Inference {
  const { provider, model, contents, config, server, streaming } = request;
  const invocation = call.handler.startInference({
    providerName: provider,
    operationName: 'generate_content',
    requestModel: modelName(model),
    requestOptions: {
      ...requestOptions({
        ...config,
        max_tokens: config?.maxOutputTokens,
        n: config?.candidateCount,
      }),
      ...(streaming && { stream: true }),
    },
    inputMessages: messages(contents),
    systemInstructions: config?.systemInstruction ? parts(config.systemInstruction) : undefined,
    attributes: defined({ [ATTR_GEN_AI_OUTPUT_TYPE]: outputType(config?.responseMimeType) }),
    ...server,
  });
  const tools = [config?.tools ?? []]
    .flat()
    .flatMap((tool: any) => tool?.functionDeclarations ?? []);
  setTools(
    invocation,
    tools.map((tool: any) => ({
      ...tool,
      parameters: jsonSchema(tool.parameters ?? tool.parametersJsonSchema),
    }))
  );
  return invocation;
}

/** Puts a response together, which may come in chunks of the same shape. */
export class GenerateReader implements StreamReader<Inference> {
  private readonly response: any = {};
  private readonly candidates = new Map<number, { parts: MessagePart[]; finish?: string }>();

  add(chunk: any): boolean {
    let hasOutput = false;
    for (const key of ['responseId', 'modelVersion', 'usageMetadata']) {
      this.response[key] = chunk?.[key] ?? this.response[key];
    }
    for (const candidate of chunk?.candidates ?? []) {
      const index = candidate.index ?? 0;
      const state = this.candidates.get(index) ?? { parts: [] };
      this.candidates.set(index, state);
      const reason = finishReason(candidate.finishReason);
      state.finish = (reason && FINISH_REASONS[reason]) ?? reason ?? state.finish;
      for (const part of parts(candidate.content ?? [])) {
        hasOutput = true;
        const last = state.parts.at(-1);
        const joins = part.type === 'text' || part.type === 'reasoning';
        if (joins && last?.type === part.type) (last as any).content += (part as any).content;
        else state.parts.push(part);
      }
    }
    return hasOutput;
  }

  finish(invocation: Inference): void {
    const { responseId, modelVersion, usageMetadata: usage } = this.response;
    if (text(responseId)) invocation.setResponseId(responseId);
    if (text(modelVersion)) invocation.setResponseModel(modelVersion);
    const thoughts = number(usage?.thoughtsTokenCount);
    const answer = number(usage?.candidatesTokenCount);
    invocation.setUsage({
      inputTokenCount: number(usage?.promptTokenCount),
      // Google counts thinking apart, and bills it as output.
      outputTokenCount: answer === undefined ? thoughts : answer + (thoughts ?? 0),
      cacheReadTokenCount: number(usage?.cachedContentTokenCount),
      reasoningTokenCount: thoughts,
    });
    const candidates = [...this.candidates.values()];
    setFinishReasons(
      invocation,
      candidates.map(({ finish }) => finish)
    );
    invocation.addOutputMessages(
      candidates.map(({ parts, finish }) => outputMessage(parts, finish))
    );
  }
}

export function finishGenerate(invocation: Inference, response: unknown): void {
  const reader = new GenerateReader();
  reader.add(response);
  reader.finish(invocation);
}
