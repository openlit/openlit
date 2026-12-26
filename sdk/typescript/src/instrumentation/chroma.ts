/** Chroma: collections and the queries run on them. */
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_BATCH_SIZE,
} from '@opentelemetry/semantic-conventions';
import { batchSize, count, databasePatches, queryParameters, serverAttributes } from '../database';
import { defineIntegration, type Call } from '../integration';

/** Count records, which are grouped by query when a call can hold several. */
const rows = ({ ids }: any) => count(ids?.flat());
const batch =
  (name: string) =>
  ({ params }: Call) => ({ [ATTR_DB_OPERATION_BATCH_SIZE]: batchSize(params[name]) });

const queries = databasePatches(
  'chroma',
  '',
  (call) => ({
    [ATTR_DB_COLLECTION_NAME]: call.instance._name,
    [ATTR_DB_NAMESPACE]: call.instance.database,
    ...serverAttributes(call.instance.apiClient?.getConfig?.().baseUrl),
    ...queryParameters(call, ['queryTexts', 'where', 'whereDocument', 'nResults', 'limit']),
  }),
  [
    { method: ['add', 'update', 'upsert', 'delete'], describe: batch('ids') },
    { method: 'count' },
    { method: ['get', 'peek'], rows },
    { method: 'query', describe: batch('queryTexts'), rows },
    {
      method: 'search',
      describe: ({ params }) => ({ [ATTR_DB_OPERATION_BATCH_SIZE]: batchSize(params) }),
      rows,
    },
  ]
);

const CLIENT = 'ChromaClient.prototype';
const collections = databasePatches(
  'chroma',
  CLIENT,
  ({ instance, params }) => ({
    [ATTR_DB_COLLECTION_NAME]: typeof params === 'string' ? params : params.name,
    [ATTR_DB_NAMESPACE]: instance.database,
    ...serverAttributes(instance._path ?? instance.apiClient?.getConfig?.().baseUrl),
  }),
  [{ method: ['createCollection', 'getOrCreateCollection', 'deleteCollection'] }]
);

export default defineIntegration('chroma', [
  {
    name: 'chromadb',
    patches: [
      ...collections.map((patch) => ({
        ...patch,
        // The library does not export the class of its collections.
        finish: (_: unknown, collection: unknown, call: Call) => call.patch(collection, queries),
      })),
      { on: CLIENT, method: ['getCollection', 'collection'], returns: () => queries },
    ],
  },
]);
