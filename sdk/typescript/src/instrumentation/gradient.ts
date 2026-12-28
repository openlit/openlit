/** DigitalOcean Gradient: models, hosted agents and images. */
import { chatPatch, remoteAgentPatch, server, type FindServer } from '../chat';
import { defineIntegration } from '../integration';
import { imagePatch } from '../media';

const PROVIDER = 'digitalocean';

/** Models and agents each have an address of their own, unless the app gave one for all. */
function serverOf(endpoint: 'inferenceEndpoint' | 'agentEndpoint'): FindServer {
  return ({ instance }) => {
    const client = instance?._client;
    const url = client?.[endpoint];
    if (!url || client.baseURL !== 'https://api.digitalocean.com') return server(client?.baseURL);
    return server(/^https?:/.test(url) ? url : `https://${url}`);
  };
}

const models = { server: serverOf('inferenceEndpoint') };

export default defineIntegration('gradient', [
  {
    name: '@digitalocean/gradient',
    patches: [
      chatPatch('Gradient.Chat.Completions.prototype', 'create', PROVIDER, models),
      remoteAgentPatch(
        'Gradient.Agents.Chat.Completions.prototype',
        'create',
        PROVIDER,
        () => undefined,
        { server: serverOf('agentEndpoint') }
      ),
      imagePatch('Gradient.Images.prototype', 'generate', PROVIDER, models.server),
    ],
  },
]);
