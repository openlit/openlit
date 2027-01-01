/** Cohere: chat and embeddings, in both versions of its API, and transcription. */
import { chatPatch, embeddingsPatch, number, server, text, type FindServer } from '../chat';
import { defineIntegration, type Patch } from '../integration';
import { transcriptPatch } from '../media';

const PROVIDER = 'cohere';
const FINISH_REASONS: Record<string, string> = {
  COMPLETE: 'stop',
  STOP_SEQUENCE: 'stop',
  MAX_TOKENS: 'length',
  TOOL_CALL: 'tool_call',
  ERROR: 'error',
  TIMEOUT: 'error',
};

const findServer: FindServer = ({ instance }) => {
  const { baseUrl, environment } = instance?._options ?? {};
  return server(baseUrl ?? environment ?? 'https://api.cohere.com');
};

const finishReason = (value: unknown) => {
  const reason = text(value);
  return reason && (FINISH_REASONS[reason] ?? reason);
};

/** Billed units come first, as the conventions ask. */
function usage(counts: any) {
  if (!counts) return undefined;
  const { billedUnits, tokens, cachedTokens } = counts;
  return {
    prompt_tokens: number(billedUnits?.inputTokens) ?? number(tokens?.inputTokens),
    completion_tokens: number(billedUnits?.outputTokens) ?? number(tokens?.outputTokens),
    prompt_tokens_details: { cached_tokens: cachedTokens },
  };
}

function response(answer: any) {
  const { toolPlan, ...message } = answer?.message ?? {};
  return {
    id: answer?.id,
    usage: usage(answer?.usage),
    choices: [
      {
        finish_reason: finishReason(answer?.finishReason),
        message: { ...message, reasoning: toolPlan },
      },
    ],
  };
}

function chunk(event: any) {
  const { delta } = event;
  const { content, toolCalls: tool, toolPlan } = delta?.message ?? {};
  return {
    id: event.type === 'message-start' ? event.id : undefined,
    usage: usage(delta?.usage),
    choices: [
      {
        finish_reason: finishReason(delta?.finishReason),
        delta: {
          content: content && [content],
          reasoning: toolPlan,
          tool_calls: tool && [{ ...tool, index: event.index }],
        },
      },
    ],
  };
}

const ROLES: Record<string, string> = { CHATBOT: 'assistant', SYSTEM: 'system', TOOL: 'tool' };

/** The first version of the API takes the last message apart from the ones before it. */
function requestV1(params: any) {
  const history = (params.chatHistory ?? []).map((item: any) => ({
    role: ROLES[item.role] ?? 'user',
    content: item.message,
  }));
  return {
    ...params,
    system: params.preamble,
    messages: [...history, { role: 'user', content: params.message }],
  };
}

function responseV1(answer: any) {
  return {
    id: answer?.generationId,
    usage: usage(answer?.meta),
    choices: [
      {
        finish_reason: finishReason(answer?.finishReason),
        message: {
          content: answer?.text,
          tool_calls: answer?.toolCalls?.map(({ name, parameters }: any) => ({
            function: { name, arguments: parameters },
          })),
        },
      },
    ],
  };
}

function chunkV1(event: any) {
  if (event?.eventType === 'text-generation') return { choices: [{ text: event.text }] };
  if (event?.eventType !== 'stream-end') return {};
  const { choices, ...rest } = responseV1(event.response);
  const { tool_calls } = choices[0]!.message;
  return {
    ...rest,
    choices: [{ finish_reason: finishReason(event.finishReason), delta: { tool_calls } }],
  };
}

function patches(on: string, options: object): Patch[] {
  return [
    chatPatch(on, 'chat', PROVIDER, options),
    chatPatch(on, 'chatStream', PROVIDER, { ...options, streaming: true }),
    embeddingsPatch(on, 'embed', PROVIDER, {
      server: findServer,
      response: ({ meta }) => ({
        usage: {
          prompt_tokens: number(meta?.billedUnits?.inputTokens) ?? meta?.billedUnits?.imageTokens,
        },
      }),
    }),
  ];
}

export default defineIntegration('cohere', [
  {
    name: 'cohere-ai',
    versions: ['>=7.14.0'],
    files: ['api/resources/v2/client/Client.js'],
    patches: patches('V2Client.prototype', { server: findServer, response, chunk }),
  },
  {
    name: 'cohere-ai',
    versions: ['>=7.14.0'],
    files: ['Client.js'],
    patches: patches('CohereClient.prototype', {
      server: findServer,
      request: requestV1,
      response: responseV1,
      chunk: chunkV1,
    }),
  },
  {
    name: 'cohere-ai',
    files: ['api/resources/audio/resources/transcriptions/client/Client.js'],
    patches: [transcriptPatch('TranscriptionsClient.prototype', 'create', PROVIDER)],
  },
]);
