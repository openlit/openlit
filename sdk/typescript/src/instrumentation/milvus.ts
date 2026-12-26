/** Milvus: collections, entities and queries. */
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_BATCH_SIZE,
} from '@opentelemetry/semantic-conventions';
import { text } from '../chat';
import { batchSize, count, databasePatches, queryParameters, serverAttributes } from '../database';
import { defineIntegration, type Call } from '../integration';

const batch =
  (...names: string[]) =>
  ({ params }: Call) => {
    const items = names.map((name) => params[name]).find(Boolean);
    return { [ATTR_DB_OPERATION_BATCH_SIZE]: batchSize(items) };
  };

export default defineIntegration('milvus', [
  {
    name: '@zilliz/milvus2-sdk-node',
    patches: databasePatches(
      'milvus',
      'MilvusClient.prototype',
      (call) => {
        const { address, database } = call.instance.config ?? {};
        const url = text(address);
        return {
          [ATTR_DB_COLLECTION_NAME]: text(call.params.collection_name),
          [ATTR_DB_NAMESPACE]: text(call.params.db_name) ?? text(database),
          ...serverAttributes(url && !url.includes('://') ? `http://${url}` : url),
          ...queryParameters(call, ['filter', 'expr', 'limit', 'output_fields']),
        };
      },
      [
        { method: ['createCollection', 'dropCollection', 'count'] },
        { method: ['insert', 'upsert'], describe: batch('data', 'fields_data') },
        { method: ['delete', 'deleteEntities'], operation: 'delete', describe: batch('ids') },
        { method: ['get', 'query'], rows: ({ data }) => count(data) },
        // Grouped by query when there were several.
        { method: ['search', 'hybridSearch'], rows: ({ results }) => count(results?.flat()) },
      ]
    ),
  },
]);
