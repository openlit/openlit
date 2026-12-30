/** Portkey: chat, and the prompts it keeps. */
import { chatPatch, server, startChat, text, type FindServer, type Inference } from '../chat';
import { defineIntegration, type Call, type Patch } from '../integration';
import { ATTR_GEN_AI_PROMPT_NAME } from '../semconv';

/** The names the conventions have for the providers behind Portkey. */
const PROVIDERS: Record<string, string> = {
  'azure-openai': 'azure.ai.openai',
  azure_openai: 'azure.ai.openai',
  azure: 'azure.ai.inference',
  'azure-ai-inference': 'azure.ai.inference',
  bedrock: 'aws.bedrock',
  'aws-bedrock': 'aws.bedrock',
  'amazon-bedrock': 'aws.bedrock',
  'vertex-ai': 'gcp.vertex_ai',
  vertexai: 'gcp.vertex_ai',
  'google-vertex-ai': 'gcp.vertex_ai',
  google: 'gcp.gemini',
  gemini: 'gcp.gemini',
  'google-generativeai': 'gcp.gemini',
  'mistral-ai': 'mistral',
  mistralai: 'mistral',
  'perplexity-ai': 'perplexity',
  'x-ai': 'x_ai',
  xai: 'x_ai',
  watsonx: 'ibm.watsonx.ai',
  'ibm-watsonx': 'ibm.watsonx.ai',
};

function providerOf({ instance }: Call): string {
  const name = text(instance.client?.provider)?.toLowerCase();
  return name ? (PROVIDERS[name] ?? name) : 'portkey';
}

const findServer: FindServer = ({ instance }) => server(instance.client?.baseURL);

/** The package keeps these classes to itself, so they are found through a client. */
function patch(resource: 'chat' | 'prompts', start: (call: Call) => Inference): Patch<Inference> {
  return {
    ...chatPatch('', 'create', ''),
    on({ Portkey }) {
      return Object.getPrototypeOf(new Portkey({ apiKey: 'none' })[resource].completions);
    },
    start,
  };
}

export default defineIntegration('portkey', [
  {
    name: 'portkey-ai',
    patches: [
      patch('chat', (call) =>
        startChat(call, providerOf(call), {
          server: findServer,
          // A model can come from the config that is kept at Portkey.
          model: ({ params }) => text(params.model) ?? 'portkey-default',
        })
      ),
      patch('prompts', (call) => {
        const invocation = startChat(call, providerOf(call), { server: findServer });
        const prompt = text(call.params.promptID);
        if (prompt) invocation.setAttribute(ATTR_GEN_AI_PROMPT_NAME, prompt);
        return invocation;
      }),
    ],
  },
]);
