/**
 * Azure AI Inference: chat and embeddings.
 *
 * The library has tracing of its own, which needs another package to turn on and
 * follows conventions that have since been replaced, so it is left off.
 */
import { Transform } from 'node:stream';
import { trace } from '@opentelemetry/api';
import { chatPatch, ChatStream, embeddingsPatch, server, type Inference } from '../chat';
import { defineIntegration, type Patch } from '../integration';
import { markClosedEarly } from '../upstream';

const PROVIDER = 'azure.ai.inference';
/** What sends the request, once called. Until then the result is only a plan. */
const SENDERS = ['then', 'asNodeStream', 'asBrowserStream'];

function requests(endpoint: unknown, path: unknown): Patch[] {
  const options = { server: () => server(endpoint) };
  const embeddings = embeddingsPatch('', 'post', PROVIDER, options);
  const patches: Record<string, Patch> = {
    '/chat/completions': chatPatch('', 'post', PROVIDER, options),
    '/embeddings': embeddings,
    '/images/embeddings': embeddings,
  };
  const patch = patches[String(path)];
  if (!patch) return [];
  return [
    {
      ...patch,
      start: (call) => patch.start!({ ...call, params: call.params.body ?? {} }),
      finish: (invocation, response, call) => {
        if (Number(response?.status) >= 400) {
          invocation.fail({ errorType: String(response.status) });
        } else {
          patch.finish!(invocation, response?.body, call);
        }
      },
      observe: observeRequest,
    },
  ];
}

const observeRequest: Patch['observe'] = (request, invocation, done, fail) => {
  for (const name of SENDERS) {
    const send = request[name];
    if (typeof send !== 'function') continue;
    request[name] = (...args: any[]) => {
      const sent: Promise<any> = invocation.withContext(() =>
        name === 'then' ? new Promise((...both) => send.apply(request, both)) : send.apply(request)
      );
      const seen = sent.then(
        (response) => {
          if (name !== 'asNodeStream' || !response?.body) done(response);
          else response.body = observeBody(response, invocation as Inference);
          return response;
        },
        (error) => {
          fail(error);
          throw error;
        }
      );
      return name === 'then' ? seen.then(...args) : seen;
    };
  }
};

/** Read server-sent events as they pass through to the app. */
function observeBody({ status, body }: any, invocation: Inference): Transform {
  const stream = new ChatStream();
  const decoder = new TextDecoder();
  let rest = '';
  const end = () => {
    if (invocation.isEnded()) return;
    if (Number(status) >= 400) return invocation.fail({ errorType: String(status) });
    stream.finish(invocation);
    invocation.stop();
  };
  const observer = new Transform({
    transform(chunk, _, callback) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        const data = /^data: (\{.*)/.exec(line)?.[1];
        try {
          if (data && stream.add(JSON.parse(data))) invocation.recordStreamChunk();
        } catch {
          // The app reports malformed data; it is not ours to judge.
        }
      }
      callback(null, chunk);
    },
    flush(callback) {
      end();
      callback();
    },
  });
  observer.on('close', () => {
    // The app stopped reading, or this would be over by now.
    if (!invocation.isEnded()) markClosedEarly(trace.getSpan(invocation.getContext())!);
    end();
    body.destroy?.();
  });
  body.on('error', (error: Error) => {
    stream.finish(invocation);
    invocation.fail({ exception: error });
    observer.destroy(error);
  });
  return body.pipe(observer);
}

export default defineIntegration('azure-ai-inference', [
  {
    name: '@azure-rest/ai-inference',
    patches: [
      {
        on: '',
        method: 'default',
        returns: ({ args: [endpoint] }) => [
          {
            on: '',
            method: ['path', 'pathUnchecked'],
            returns: ({ args: [path] }) => requests(endpoint, path),
          },
        ],
      },
    ],
  },
]);
