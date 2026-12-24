/** Mem0: memories stored and searched, in process or on the Mem0 platform. */
import type { Attributes } from '@opentelemetry/api';
import { number, text } from '../chat';
import { serverAttributes } from '../database';
import { defineIntegration, type Call, type Patch } from '../integration';
import { memoryPatch, type MemoryOperation, type MemoryRecord } from '../memory';
import {
  ATTR_GEN_AI_PROVIDER_NAME,
  GEN_AI_MEMORY_RECORD_COUNT,
  GEN_AI_MEMORY_RECORD_ID,
  GEN_AI_MEMORY_STORE_ID,
} from '../semconv';

/** Unless told not to infer, Mem0 decides what to add and what to update. */
const add = ({ args }: Call): MemoryOperation =>
  args[1]?.infer === false ? 'create_memory' : 'upsert_memory';

/** The memories returned: a list, one memory, or a pending job that says nothing of any. */
function records(response: any): MemoryRecord[] | undefined {
  const found = response?.results ?? (response?.memory ? [response] : response);
  if (!Array.isArray(found)) return undefined;
  return found.map(({ id, memory, score, metadata }) => {
    return { id, content: memory, score: number(score), metadata: metadata ?? undefined };
  });
}

function patches(on: string, describe: (instance: any) => Attributes): Patch[] {
  const patch = (
    method: string,
    operation: Parameters<typeof memoryPatch>[2],
    describeCall: (call: Call) => Attributes & { query?: string },
    read?: typeof records
  ) =>
    memoryPatch(
      on,
      method,
      operation,
      (call) => ({ ...describe(call.instance), ...describeCall(call) }),
      read
    );
  const one = ({ args }: Call) => ({
    [GEN_AI_MEMORY_RECORD_ID]: text(args[0]),
    [GEN_AI_MEMORY_RECORD_COUNT]: 1,
  });
  const batch = ({ args }: Call) => ({ [GEN_AI_MEMORY_RECORD_COUNT]: args[0]?.length });
  return [
    patch('add', add, () => ({}), records),
    patch('search', 'search_memory', ({ args }) => ({ query: text(args[0]) }), records),
    patch('get', 'search_memory', one, records),
    patch('getAll', 'search_memory', () => ({}), records),
    patch('update', 'update_memory', one),
    patch('delete', 'delete_memory', one),
    patch('deleteAll', 'delete_memory', () => ({})),
    patch('batchUpdate', 'update_memory', batch),
    patch('batchDelete', 'delete_memory', batch),
  ];
}

export default defineIntegration('mem0', [
  {
    name: 'mem0ai',
    patches: patches('MemoryClient.prototype', ({ projectId, host }) => ({
      [ATTR_GEN_AI_PROVIDER_NAME]: 'mem0',
      [GEN_AI_MEMORY_STORE_ID]: projectId == null ? undefined : String(projectId),
      ...serverAttributes(host),
    })),
  },
  // The models and vector stores beneath have their own spans.
  {
    name: 'mem0ai',
    files: ['dist/oss/index.js', 'dist/oss/index.mjs'],
    patches: patches('Memory.prototype', ({ collectionName }) => ({
      [GEN_AI_MEMORY_STORE_ID]: text(collectionName),
    })),
  },
]);
