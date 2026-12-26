/**
 * LlamaIndex: agents, their tools, query engines and retrievers.
 *
 * It calls models through the clients of their providers, which are recorded there.
 */
import { context, createContextKey } from '@opentelemetry/api';
import { setAnswer, setOutput, startWorkflow } from '../agents';
import {
  contentParts,
  inputMessages,
  messageParts,
  number,
  outputMessage,
  text,
  type Agent,
  type Tool,
} from '../chat';
import { defineIntegration, type Call, type LibraryModule, type Patch } from '../integration';
import { setDocuments, startRetrieval } from '../memory';
import type { Operation } from '../operation';
import { activeTool } from '../upstream';

/** Holds the agent being run, whose `run()` goes through its `runStream()`. */
const RUNNING = createContextKey('openlit.llamaindex.agent');
const IN_ENGINE = createContextKey('openlit.llamaindex.engine');

function startAgent(call: Call): Agent | undefined {
  const { instance: workflow, args, handler } = call;
  if (context.active().getValue(RUNNING) === workflow) return undefined;
  const [input, options] = args;
  const agent = workflow.agents?.get(workflow.rootAgentName);
  return handler.startLocalAgent({
    agentName: text(workflow.rootAgentName),
    agentDescription: text(agent?.description),
    requestModel: text(agent?.llm?.metadata?.model),
    systemInstructions: agent?.systemPrompt ? contentParts(agent.systemPrompt) : undefined,
    inputMessages: [...inputMessages(options?.chatHistory), ...inputMessages(input)],
    parentContext: context.active().setValue(RUNNING, workflow),
  });
}

function finishAgent(agent: Agent, event: any): void {
  const { message, object } = event?.data ?? {};
  if (object !== undefined) setAnswer(agent, object);
  else if (message) agent.addOutputMessages([outputMessage(messageParts(message))]);
}

const agents: Patch<Agent>[] = [
  {
    on: 'AgentWorkflow.prototype',
    method: ['run', 'runStream'],
    start: startAgent,
    finish: finishAgent,
    stream() {
      let last: any;
      return {
        add: (event) => (last = event),
        finish: (agent) => finishAgent(agent, last),
      };
    },
  },
];

/** An agent's tool call, which knows the id the model gave it. */
const agentTools: Patch<Tool> = {
  on: 'AgentWorkflow.prototype',
  method: 'callTool',
  start({ handler, instance, params }) {
    const tool = instance.agents
      ?.get(params.agentName)
      ?.tools.find(({ metadata }: any) => metadata.name === params.toolName);
    return handler.startTool({
      toolName: String(params.toolName),
      toolCallId: text(params.toolId),
      toolType: 'function',
      toolDescription: text(tool?.metadata.description),
      toolArguments: params.toolKwargs,
    });
  },
  finish: (tool, result) => tool.setResult(result),
};

/** Any other call of a tool, such as by a model's `exec()`. */
const toolCalls = (): Patch[] => [
  {
    on: '',
    method: 'call',
    start({ handler, instance, params }) {
      const { name, description } = instance.metadata;
      if (activeTool(name)) return undefined;
      return handler.startTool({
        toolName: name,
        toolType: 'function',
        toolDescription: text(description),
        toolArguments: params,
      });
    },
    finish: (tool, result) => tool.setResult(result),
  },
  { on: '', method: 'bind', returns: toolCalls },
];

const queryEngine: Patch<Operation> = {
  on: 'BaseQueryEngine.prototype',
  method: 'query',
  start(call) {
    // Engines that split a question run others for its parts.
    if (context.active().getValue(IN_ENGINE)) return undefined;
    return startWorkflow(call, {
      name: call.instance.constructor.name,
      input: inputMessages(question(call.params.query)),
      parentContext: context.active().setValue(IN_ENGINE, true),
    });
  },
  finish: (invocation, response) =>
    setOutput(invocation, outputMessage(messageParts(response?.message))),
  stream() {
    let answer = '';
    return {
      add: (chunk) => (answer += chunk?.message?.content ?? chunk?.delta ?? ''),
      finish: (invocation) =>
        setOutput(invocation, outputMessage([{ type: 'text', content: answer }])),
    };
  },
};

/** The text of a question: a string, or a bundle that has it under `query`. */
const question = (value: any): unknown => value?.query ?? value;

const retriever: Patch<Operation> = {
  on: 'BaseRetriever.prototype',
  method: 'retrieve',
  start: (call) =>
    startRetrieval(call, {
      provider: 'llama_index',
      source: call.instance.constructor.name,
      query: question(call.params),
      topK: number(call.instance.similarityTopK ?? call.instance.topK?.TEXT),
      inProcess: true,
    }),
  finish: (invocation, found) =>
    setDocuments(
      invocation,
      (Array.isArray(found) ? found : []).map(({ node, score }) => ({ id: node?.id_, score }))
    ),
};

const core = (folder: string, patches: Patch[]): LibraryModule => ({
  name: '@llamaindex/core',
  files: ['cjs', 'js'].map((extension) => `${folder}/dist/index.${extension}`),
  withoutMain: true,
  patches,
});

export default defineIntegration('llamaindex', [
  { name: '@llamaindex/workflow', patches: [...agents, agentTools] },
  core('tools', [
    { on: '', method: 'tool', returns: toolCalls },
    { on: 'FunctionTool', method: 'from', returns: toolCalls },
  ]),
  core('query-engine', [queryEngine]),
  core('retriever', [retriever]),
]);
