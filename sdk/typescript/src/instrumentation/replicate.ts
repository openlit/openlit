/** Replicate: models of every kind, run by name. */
import { inputMessages, server, text, type FindServer, type Inference } from '../chat';
import { defineIntegration } from '../integration';
import { setTextOutput } from '../media';

const findServer: FindServer = ({ instance }) => server(instance?.baseUrl);

export default defineIntegration('replicate', [
  {
    name: 'replicate',
    patches: [
      {
        on: (exports) => (exports.default ?? exports).prototype,
        method: ['run', 'stream'],
        start(call) {
          const { input = {} } = call.args[1] ?? {};
          return call.handler.startInference({
            providerName: 'replicate',
            operationName: 'generate_content',
            requestModel: text(call.args[0]),
            requestOptions: {
              temperature: input.temperature,
              topP: input.top_p,
              maxTokens: input.max_tokens ?? input.max_new_tokens,
            },
            inputMessages: inputMessages(input.prompt ?? input.messages),
            systemInstructions: input.system_prompt && [
              { type: 'text', content: String(input.system_prompt) },
            ],
            ...findServer(call),
          });
        },
        // Language models give their text in pieces. Others give files.
        finish(invocation: Inference, output) {
          const pieces = Array.isArray(output) ? output : [output];
          if (pieces.every((piece) => typeof piece === 'string')) {
            setTextOutput(invocation, pieces.join(''));
          }
        },
        stream() {
          let output = '';
          return {
            add(event) {
              if (event?.event !== 'output' || !event.data) return false;
              output += event.data;
              return true;
            },
            finish: (invocation) => setTextOutput(invocation, output),
          };
        },
      },
    ],
  },
]);
