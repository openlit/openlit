/**
 * Every instrumentation OpenLIT turns on, and the libraries each one is for.
 *
 * OpenTelemetry's come first. Ours fill the gaps.
 */
import { context, diag, type MeterProvider, type TracerProvider } from '@opentelemetry/api';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { isTracingSuppressed } from '@opentelemetry/core';
import type { IntegrationConfig } from './integration';
import { BUILT_IN } from './native';

export interface Options extends IntegrationConfig {
  tracerProvider: TracerProvider;
  meterProvider: MeterProvider;
}

interface Entry {
  /** What an app imports, and files to patch. The ES module loader looks for these. */
  libraries: (string | RegExp)[];
  /** Where the instrumentation is, and what it is called there. */
  from: [module: string, name: string];
  /** What only this one takes. */
  config?: object;
}

const upstream = (
  library: string,
  name: string,
  libraries: Entry['libraries'] = [library],
  config?: object
) => ({
  libraries,
  from: [`@opentelemetry/instrumentation-${library}`, name] as [string, string],
  config,
});
const ours = (file: string, libraries: Entry['libraries']): Entry => ({
  libraries,
  from: [`./instrumentation/${file}`, 'default'],
});

/** What the SDK sends itself has no span, and does not belong in the metrics either. */
const isOwnRequest = () => isTracingSuppressed(context.active());
/** Nor does what OpenAI Agents sends its own dashboard. */
const TRACES_OF_OPENAI = '/v1/traces/ingest';

export const REGISTRY: Record<string, Entry> = {
  // GenAI, from OpenTelemetry.
  beeai: upstream('beeai', 'BeeAIInstrumentation', ['beeai-framework']),

  // GenAI, from OpenTelemetry or built in, with additions of ours.
  'ai-sdk': ours('ai-sdk', []),
  anthropic: ours('anthropic', [
    '@anthropic-ai/sdk',
    /@anthropic-ai\/sdk\/resources\/(beta\/)?messages\/messages\.m?js$/,
  ]),
  bedrock: ours('bedrock', ['@smithy/core/client', '@smithy/smithy-client']),
  openai: ours('openai', ['openai']),
  'openai-agents': ours('openai-agents', ['@openai/agents']),

  // GenAI, ours.
  ai21: ours('ai21', ['ai21']),
  assemblyai: ours('assemblyai', ['assemblyai']),
  'azure-ai-inference': ours('azure-ai-inference', ['@azure-rest/ai-inference']),
  'browser-use': ours('browser-use', [/browser-use\/dist\/(agent|controller)\/service\.js$/]),
  'claude-agent-sdk': ours('claude-agent-sdk', ['@anthropic-ai/claude-agent-sdk']),
  cohere: ours('cohere', ['cohere-ai']),
  'cursor-sdk': ours('cursor-sdk', ['@cursor/sdk']),
  elevenlabs: ours('elevenlabs', ['@elevenlabs/elevenlabs-js']),
  firecrawl: ours('firecrawl', ['@mendable/firecrawl-js']),
  'google-genai': ours('google-genai', ['@google/genai']),
  gradient: ours('gradient', ['@digitalocean/gradient']),
  groq: ours('groq', ['groq-sdk']),
  huggingface: ours('huggingface', [
    '@huggingface/inference',
    /@huggingface\/inference\/dist\/esm\/tasks\/\w+\/\w+\.js$/,
  ]),
  julep: ours('julep', ['@julep/sdk']),
  langchain: ours('langchain', [
    /@langchain\/(core\/dist\/(language_models|tools|retrievers|runnables)|langgraph\/dist\/pregel)\/\w+\.js$/,
  ]),
  letta: ours('letta', ['@letta-ai/letta-client']),
  llamaindex: ours('llamaindex', [
    '@llamaindex/workflow',
    /@llamaindex\/core\/(query-engine|retriever|tools)\/dist\/index\.js$/,
  ]),
  mcp: ours('mcp', [
    '@modelcontextprotocol/client',
    '@modelcontextprotocol/server',
    /@modelcontextprotocol\/sdk\/dist\/esm\/shared\/protocol\.js$/,
  ]),
  mem0: ours('mem0', ['mem0ai', /mem0ai\/dist\/oss\/index\.mjs$/]),
  ollama: ours('ollama', ['ollama']),
  oci: ours('oci', ['oci-generativeaiinference']),
  portkey: ours('portkey', ['portkey-ai']),
  premai: ours('premai', ['premai']),
  replicate: ours('replicate', ['replicate']),
  sarvam: ours('sarvam', ['sarvamai']),
  together: ours('together', ['together-ai']),
  transformers: ours('transformers', ['@huggingface/transformers']),
  typesafe: ours('typesafe', ['@typesafe-ai/sdk']),
  vertexai: ours('vertexai', ['@google-cloud/vertexai']),

  // Vector databases, ours.
  astra: ours('astra', ['@datastax/astra-db-ts']),
  chroma: ours('chroma', ['chromadb']),
  milvus: ours('milvus', ['@zilliz/milvus2-sdk-node']),
  pinecone: ours('pinecone', ['@pinecone-database/pinecone']),
  qdrant: ours('qdrant', ['@qdrant/js-client-rest']),

  // Web and database libraries, from OpenTelemetry.
  http: upstream('http', 'HttpInstrumentation', ['http', 'https'], {
    ignoreOutgoingRequestHook: isOwnRequest,
  }),
  undici: upstream('undici', 'UndiciInstrumentation', [], {
    ignoreRequestHook: ({ path }: { path?: string }) => isOwnRequest() || path === TRACES_OF_OPENAI,
  }),
  express: upstream('express', 'ExpressInstrumentation'),
  // Listens to Fastify itself, so there is nothing to patch.
  fastify: {
    libraries: [],
    from: ['@fastify/otel', 'FastifyOtelInstrumentation'],
    config: { registerOnInitialization: true },
  },
  koa: upstream('koa', 'KoaInstrumentation'),
  hapi: upstream('hapi', 'HapiInstrumentation', ['@hapi/hapi']),
  'nestjs-core': upstream('nestjs-core', 'NestInstrumentation', ['@nestjs/core']),
  pg: upstream('pg', 'PgInstrumentation', ['pg', 'pg-pool']),
};

/** Other ways to spell a library's name. */
const ALIASES: Record<string, string> = {
  'aws-sdk': 'bedrock',
  'google-ai': 'google-genai',
  'google-ai-studio': 'google-genai',
  langgraph: 'langchain',
  'llama-index': 'llamaindex',
  nestjs: 'nestjs-core',
  'oci-genai': 'oci',
  'vercel-ai': 'ai-sdk',
};

export function canonicalName(name: string): string {
  const lowered = name.trim().toLowerCase().replaceAll('_', '-');
  return ALIASES[lowered] ?? lowered;
}

export function isKnown(name: string): boolean {
  return name in REGISTRY || BUILT_IN.includes(name);
}

/** The module specifiers the ES module loader has to let instrumentations see. */
export const LIBRARIES = Object.values(REGISTRY).flatMap(({ libraries }) => libraries);

/** Kept for the next `init()`: a library stays patched, and is not loaded a second time. */
const made = new Map<string, Instrumentation>();

/** Turn on everything that is not disabled. */
export function instrument(
  disabled: ReadonlySet<string>,
  { tracerProvider, meterProvider, ...shared }: Options
): Map<string, Instrumentation> {
  const active = new Map<string, Instrumentation>();
  for (const [name, { from, config }] of Object.entries(REGISTRY)) {
    let instrumentation = made.get(name);
    if (disabled.has(name)) {
      instrumentation?.disable();
      continue;
    }
    try {
      if (instrumentation) {
        instrumentation.setConfig?.({ ...instrumentation.getConfig?.(), ...shared, ...config });
        instrumentation.enable();
      } else {
        const Instrumentor = require(from[0])[from[1]];
        instrumentation = new Instrumentor({
          ...shared,
          ...config,
          enabled: true,
        }) as Instrumentation;
        made.set(name, instrumentation);
      }
      instrumentation.setTracerProvider(tracerProvider);
      instrumentation.setMeterProvider(meterProvider);
      active.set(name, instrumentation);
    } catch (error) {
      diag.warn(`openlit: could not turn on ${name}`, error);
    }
  }
  return active;
}
