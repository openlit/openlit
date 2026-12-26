/** TypeSafe AI: System One, which answers typed questions about a state. */
import { text, type Inference } from '../chat';
import { defineIntegration } from '../integration';
import { setTextOutput, setTokens, startMedia } from '../media';

export default defineIntegration('typesafe', [
  {
    name: '@typesafe-ai/sdk',
    patches: [
      {
        on: 'TypeSafeClient.prototype',
        method: 'systemOne',
        start(call) {
          const { state, questions, model } = call.params;
          return startMedia(call, {
            provider: 'typesafe',
            type: 'json',
            model: model ?? call.instance.defaultModel,
            prompt: JSON.stringify({ state, questions }),
          });
        },
        finish(invocation: Inference, response) {
          const model = text(response?.model);
          if (model) invocation.setResponseModel(model);
          setTokens(invocation, response?.usage);
          setTextOutput(invocation, JSON.stringify(response?.answers));
        },
      },
    ],
  },
]);
