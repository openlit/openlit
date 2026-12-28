/**
 * Real clients' calls, which every OpenLIT SDK has to record the same way.
 *
 * The cases live in `sdk/shared/cases/clients.json`. The Python SDK runs them too.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { shared } from '../helpers.mjs';
import { mockApi, onlySpan, readAll, require } from '../harness.mjs';

const api = await mockApi();
const { default: Anthropic } = require('@anthropic-ai/sdk');
const { GoogleGenAI } = require('@google/genai');
const { Ollama } = require('ollama');
const { OpenAI } = require('openai');
const clients = {
  anthropic: new Anthropic({ apiKey: 'test', baseURL: api.url, maxRetries: 0 }),
  'google-genai': new GoogleGenAI({ apiKey: 'test', httpOptions: { baseUrl: api.url } }),
  ollama: new Ollama({ host: api.url }),
  openai: new OpenAI({ apiKey: 'test', baseURL: `${api.url}/v1`, maxRetries: 0 }),
};

const camelCase = (name) => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
/** Google's client has names in camel case where the Python one does not. */
function camelCaseKeys(value) {
  if (Array.isArray(value)) return value.map(camelCaseKeys);
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value);
  return Object.fromEntries(entries.map(([key, item]) => [camelCase(key), camelCaseKeys(item)]));
}

const KINDS = ['INTERNAL', 'SERVER', 'CLIENT', 'PRODUCER', 'CONSUMER'];
const IGNORED = /^(server\.|gen_ai\.usage\.cost|gen_ai\.response\.time_to_first_chunk$)/;

describe('shared clients', () => {
  for (const { name, client, method, args, request, reply, expected } of shared(
    'cases/clients.json'
  ).cases) {
    it(name, async () => {
      // Google's streams end without the mark that OpenAI's have.
      const events = method === 'models.generate_content_stream' && { events: reply };
      api.answers = () => events || reply;
      const path = camelCase(method).split('.');
      const last = path.pop();
      const resource = path.reduce((owner, key) => owner[key], clients[client]);
      const inCamelCase = method.startsWith('models.');
      const input = args ?? [inCamelCase ? camelCaseKeys(request) : structuredClone(request)];
      const result = await resource[last](...input);
      if (Array.isArray(reply)) await readAll(result);
      const span = onlySpan();
      const attributes = Object.fromEntries(
        Object.entries(span.attributes).filter(([key]) => !IGNORED.test(key))
      );
      assert.deepEqual({ name: span.name, kind: KINDS[span.kind], attributes }, expected);
    });
  }
});
