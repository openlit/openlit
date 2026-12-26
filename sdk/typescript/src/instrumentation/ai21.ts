/** AI21: chat and conversational RAG. */
import { chatPatch, server } from '../chat';
import { defineIntegration } from '../integration';

const options = { server: ({ instance }: any) => server(instance.client?.baseURL) };

export default defineIntegration('ai21', [
  {
    name: 'ai21',
    patches: [
      chatPatch('Completions.prototype', 'create', 'ai21', options),
      chatPatch('ConversationalRag.prototype', 'create', 'ai21', {
        ...options,
        // Its choices are plain messages.
        response: ({ choices, ...rest }) => ({
          ...rest,
          choices: choices?.map((message: unknown) => ({ message })),
        }),
      }),
    ],
  },
]);
