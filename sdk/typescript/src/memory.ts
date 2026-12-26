/** Records memory and retrieval, following the GenAI conventions. */
import { SpanKind, type Attributes } from '@opentelemetry/api';
import { ATTR_SERVER_ADDRESS, ATTR_SERVER_PORT } from '@opentelemetry/semantic-conventions';
import { text } from './chat';
import type { Call, Patch } from './integration';
import { defined, type Operation } from './operation';
import {
  ATTR_GEN_AI_DATA_SOURCE_ID,
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_PROVIDER_NAME,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_RETRIEVAL_DOCUMENTS,
  ATTR_GEN_AI_RETRIEVAL_QUERY_TEXT,
  GEN_AI_MEMORY_QUERY_TEXT,
  GEN_AI_MEMORY_RECORD_COUNT,
  GEN_AI_MEMORY_RECORDS,
  GEN_AI_RETRIEVAL_TOP_K,
  METRIC_GEN_AI_CLIENT_OPERATION_DURATION,
  GEN_AI_RETRIEVAL_DURATION,
} from './semconv';

export type MemoryOperation =
  'search_memory' | 'create_memory' | 'update_memory' | 'upsert_memory' | 'delete_memory';

/** For calls to a provider that run no model. */
export const CLIENT_DURATION = {
  name: METRIC_GEN_AI_CLIENT_OPERATION_DURATION,
  description: 'Duration of GenAI client operation.',
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
  attributes: [
    ATTR_GEN_AI_OPERATION_NAME,
    ATTR_GEN_AI_PROVIDER_NAME,
    ATTR_GEN_AI_RESPONSE_MODEL,
    ATTR_SERVER_ADDRESS,
    ATTR_SERVER_PORT,
  ],
};

const RETRIEVAL_DURATION = {
  ...CLIENT_DURATION,
  name: GEN_AI_RETRIEVAL_DURATION,
  description: 'Duration of a retrieval operation.',
  attributes: [ATTR_GEN_AI_OPERATION_NAME],
};

export interface MemoryRecord {
  id?: unknown;
  content?: unknown;
  score?: unknown;
  metadata?: unknown;
}

/** A patch for a method that works on memories. `describe` gives what is specific to a call. */
export function memoryPatch(
  on: Patch['on'],
  method: string,
  operation: MemoryOperation | ((call: Call) => MemoryOperation),
  describe: (call: Call) => Attributes & { query?: string },
  records?: (response: any, call: Call) => MemoryRecord[] | undefined
): Patch<Operation> {
  return {
    on,
    method,
    start(call) {
      const name = typeof operation === 'string' ? operation : operation(call);
      const { query, ...attributes } = describe(call);
      return call.operation({
        name,
        attributes: {
          [ATTR_GEN_AI_OPERATION_NAME]: name,
          [GEN_AI_MEMORY_QUERY_TEXT]: query,
          ...attributes,
        },
        duration: CLIENT_DURATION,
      });
    },
    finish(invocation, response, call) {
      const found = records?.(response, call)?.map(defined);
      if (!found) return;
      invocation.setAttribute(GEN_AI_MEMORY_RECORD_COUNT, found.length);
      if (found.length) invocation.setAttribute(GEN_AI_MEMORY_RECORDS, JSON.stringify(found));
    },
  };
}

export interface Retrieval {
  provider: string;
  /** What is searched, such as a vector store. */
  source?: unknown;
  query?: unknown;
  topK?: number;
  /** A search a framework runs itself, rather than a request to a provider. */
  inProcess?: boolean;
  attributes?: Attributes;
}

/** Start a search for documents. */
export function startRetrieval(call: Call, retrieval: Retrieval): Operation | undefined {
  const source = text(retrieval.source);
  return call.operation({
    name: source && !retrieval.inProcess ? `retrieval ${source}` : 'retrieval',
    kind: retrieval.inProcess ? SpanKind.INTERNAL : SpanKind.CLIENT,
    nested: retrieval.inProcess,
    attributes: {
      [ATTR_GEN_AI_OPERATION_NAME]: 'retrieval',
      [ATTR_GEN_AI_PROVIDER_NAME]: retrieval.provider,
      [ATTR_GEN_AI_DATA_SOURCE_ID]: source,
      [ATTR_GEN_AI_RETRIEVAL_QUERY_TEXT]: Array.isArray(retrieval.query)
        ? retrieval.query.join('\n')
        : text(retrieval.query),
      [GEN_AI_RETRIEVAL_TOP_K]: retrieval.topK,
      ...retrieval.attributes,
    },
    duration: RETRIEVAL_DURATION,
  });
}

/** Record what a search found. */
export function setDocuments(invocation: Operation, documents: MemoryRecord[]): void {
  const found = documents.map(defined);
  if (found.length) invocation.setAttribute(ATTR_GEN_AI_RETRIEVAL_DOCUMENTS, JSON.stringify(found));
}
