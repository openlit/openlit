/** Oracle Cloud (OCI) Generative AI: chat and embeddings. */
import {
  chatPatch,
  embeddingsPatch,
  finishReason,
  number,
  server,
  text,
  type ChatOptions,
  type FindServer,
} from '../chat';
import { defineIntegration, type Patch } from '../integration';

const PROVIDER = 'oracle_cloud.generative_ai';
const CLIENT = 'GenerativeAiInferenceClient.prototype';

const findServer: FindServer = ({ instance }) => server(instance.endpoint);
const modelOf = ({ servingMode }: any = {}) =>
  text(servingMode?.modelId) ?? text(servingMode?.endpointId);

const toolCall = (call: any) => {
  const { name, arguments: args, parameters } = call.function ?? call;
  return { id: call.id, function: { name, arguments: args ?? parameters } };
};

/** Convert a message of any of OCI's three chat formats. */
function message(given: any) {
  const role = (text(given?.role) ?? 'assistant').toLowerCase();
  let content = given?.content ?? given?.message;
  if (role === 'tool' && Array.isArray(content)) {
    content = content.map((part) => part?.text ?? '').join('');
  }
  return {
    role: role === 'chatbot' ? 'assistant' : role,
    content,
    reasoning_content: given?.reasoningContent,
    tool_call_id: given?.toolCallId,
    tool_calls: (given?.toolCalls ?? []).map(toolCall),
  };
}

function request({ chatDetails }: any) {
  const { numGenerations, responseFormat, ...chat } = chatDetails?.chatRequest ?? {};
  // Cohere's first format sends the new message apart from the old ones.
  const messages: any[] = chat.messages ?? [
    { role: 'SYSTEM', content: chat.preambleOverride },
    ...(chat.chatHistory ?? []),
    { role: 'USER', content: chat.message },
  ];
  return {
    ...chat,
    n: numGenerations,
    reasoning_effort: text(chat.reasoningEffort)?.toLowerCase(),
    response_format: { type: text(responseFormat?.type)?.toLowerCase() },
    messages: messages
      .map(message)
      .filter(({ content, tool_calls }) => content?.length || tool_calls.length),
  };
}

/** Find the answers in a response, or in one event of a stream. */
function choices(answer: any): any[] {
  const { text: content, toolCalls, index, finishReason: finish } = answer;
  const said = answer.message ?? { content, toolCalls };
  const found: any[] = answer.choices ?? [{ index, message: said, finishReason: finish }];
  return found.map((choice) => {
    const reason = finishReason(choice.finishReason);
    return {
      index: choice.index,
      message: message(choice.message),
      finish_reason: reason === 'complete' ? 'stop' : reason,
    };
  });
}

const chatOptions: ChatOptions = {
  server: findServer,
  model: ({ params }) => modelOf(params.chatDetails),
  request,
  response({ chatResult }) {
    const answer = chatResult?.chatResponse ?? {};
    return {
      id: answer.id,
      model: chatResult?.modelId,
      usage: answer.usage,
      choices: choices(answer),
    };
  },
  chunk: (event) => ({
    ...event,
    choices: choices(event).map(({ message, ...choice }) => ({
      ...choice,
      // Cohere's last event repeats the whole text.
      delta:
        choice.finish_reason && event.apiFormat === 'COHERE'
          ? { ...message, content: undefined }
          : message,
    })),
  }),
};

/** Reads the events in a response the client gives as bytes. */
class Events {
  private readonly decoder = new TextDecoder();
  private rest = '';

  read(bytes: Uint8Array | string): unknown[] {
    this.rest += typeof bytes === 'string' ? bytes : this.decoder.decode(bytes, { stream: true });
    const lines = this.rest.split('\n');
    this.rest = lines.pop()!;
    return lines
      .filter((line) => line.startsWith('data:') && line.includes('{'))
      .map((line) => JSON.parse(line.slice('data:'.length)));
  }
}

const chat = chatPatch(CLIENT, 'chat', PROVIDER, chatOptions);
const streamed: Patch = {
  ...chat,
  stream(call, invocation) {
    const events = new Events();
    const reader = chat.stream!(call, invocation);
    return {
      add: (bytes) => events.read(bytes).filter((event) => reader.add(event)).length > 0,
      finish(done) {
        // The last event may come without a line break.
        events.read('\n').forEach((event) => reader.add(event));
        reader.finish(done);
      },
    };
  },
};

export default defineIntegration('oci', [
  {
    name: 'oci-generativeaiinference',
    patches: [
      streamed,
      embeddingsPatch(CLIENT, 'embedText', PROVIDER, {
        server: findServer,
        request: ({ embedTextDetails: details }) => ({
          model: modelOf(details),
          dimensions: number(details?.outputDimensions),
          embeddingTypes: details?.embeddingTypes,
        }),
        response: ({ embedTextResult: result }) => ({
          model: result?.modelId,
          usage: result?.usage,
        }),
      }),
    ],
  },
]);
