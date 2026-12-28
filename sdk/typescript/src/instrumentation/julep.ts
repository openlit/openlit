/** Julep: chats with its agents, and the tasks they run. */
import {
  clientServer,
  finishReason,
  inputMessages,
  messageParts,
  outputMessage,
  readResponse,
  remoteAgentPatch,
  requestOptions,
  setFinishReasons,
  text,
  asInference,
  type RemoteAgent,
} from '../chat';
import { defineIntegration, type Patch } from '../integration';
import { defined } from '../operation';
import { ATTR_GEN_AI_AGENT_ID, ATTR_GEN_AI_CONVERSATION_ID } from '../semconv';

const PROVIDER = 'julep';

const chat: Patch<RemoteAgent> = {
  ...remoteAgentPatch('Julep.Sessions.prototype', 'chat', PROVIDER, () => undefined),
  start(call) {
    const [session, params] = call.args;
    const id = text(params?.agent);
    return call.handler.startRemoteAgent({
      providerName: PROVIDER,
      agentId: id,
      requestModel: text(params?.model),
      requestOptions: requestOptions(params),
      inputMessages: inputMessages(params?.messages),
      attributes: defined({
        [ATTR_GEN_AI_AGENT_ID]: id,
        [ATTR_GEN_AI_CONVERSATION_ID]: text(session),
      }),
      ...clientServer(call),
    });
  },
  finish(agent, response) {
    const invocation = asInference(agent);
    const choices: any[] = response?.choices ?? [];
    // When Julep runs tools itself, a choice holds every message of the turn.
    const turn = choices.flatMap((choice) => choice?.messages ?? []);
    if (!turn.length) return readResponse(invocation, response);
    readResponse(invocation, { ...response, choices: [] });
    setFinishReasons(
      invocation,
      choices.map((choice) => finishReason(choice?.finish_reason))
    );
    invocation.addOutputMessages(
      turn.map((message) => outputMessage(messageParts(message), undefined, text(message?.role)))
    );
  },
};

/** Julep answers before the agent finishes the task. */
const task: Patch<RemoteAgent> = {
  on: 'Julep.Executions.prototype',
  method: 'create',
  start: (call) =>
    call.handler.startRemoteAgent({
      providerName: PROVIDER,
      inputMessages: inputMessages(JSON.stringify(call.args[1]?.input ?? null)),
      ...clientServer(call),
    }),
};

export default defineIntegration('julep', [{ name: '@julep/sdk', patches: [chat, task] }]);
