/** browser-use: agents and what they do in the browser. */
import { prompt, setAnswer } from '../agents';
import { text, type Agent, type Tool } from '../chat';
import { defineIntegration, type Patch } from '../integration';
import { defined } from '../operation';

const run: Patch<Agent> = {
  on: 'Agent.prototype',
  method: 'run',
  start: ({ handler, instance }) =>
    handler.startLocalAgent({
      agentName: 'browser_use',
      requestModel: text(instance.llm?.model),
      conversationId: text(instance.session_id),
      inputMessages: prompt(instance.task),
    }),
  finish(agent, history) {
    setAnswer(agent, history?.final_result?.() ?? '');
    // A run that fails or uses up its steps returns, and says so.
    if (history?.is_successful?.() === false || !history?.is_done?.()) {
      agent.fail({ errorType: history?.has_errors?.() ? '_OTHER' : 'incomplete' });
    }
  },
};

const act: Patch<Tool> = {
  on: 'Controller.prototype',
  method: 'act',
  start({ handler, params: action }) {
    const [name, args] = Object.entries(action).find(([, value]) => value != null) ?? [];
    if (!name) return undefined;
    return handler.startTool({ toolName: name, toolType: 'extension', toolArguments: args });
  },
  finish(tool, result) {
    const { extracted_content, error } = result ?? {};
    tool.setResult(defined({ content: extracted_content, error }));
    if (error) tool.fail({ errorType: '_OTHER' });
  },
};

export default defineIntegration('browser-use', [
  { name: 'browser-use', files: ['dist/agent/service.js'], patches: [run] },
  { name: 'browser-use', files: ['dist/controller/service.js'], patches: [act] },
]);
