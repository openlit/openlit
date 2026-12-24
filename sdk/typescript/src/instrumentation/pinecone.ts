/** Pinecone: indexes, and the vectors, records and documents in them. */
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_BATCH_SIZE,
} from '@opentelemetry/semantic-conventions';
import { text } from '../chat';
import { batchSize, count, databasePatches, queryParameters, serverAttributes } from '../database';
import { defineIntegration, type Call } from '../integration';

/** An index's host is `<name>-<project>.svc.<region>…`, which may be all that is known of it. */
function indexName(host: string | undefined): string | undefined {
  return /^(?:https?:\/\/)?(.+)-[^-.]+\.svc\./.exec(host ?? '')?.[1];
}

const batch =
  (...names: string[]) =>
  ({ params }: Call) => {
    const items = Array.isArray(params) ? params : names.map((name) => params[name]).find(Boolean);
    return { [ATTR_DB_OPERATION_BATCH_SIZE]: batchSize(items) };
  };

const data = databasePatches(
  'pinecone',
  'Index.prototype',
  (call) => {
    const { indexName: name, indexHostUrl, namespace } = call.instance.target ?? {};
    const host = text(indexHostUrl);
    const space = text(call.params.namespace) ?? text(namespace);
    return {
      [ATTR_DB_COLLECTION_NAME]: text(name) ?? indexName(host),
      [ATTR_DB_NAMESPACE]: space === '__default__' ? undefined : space,
      ...serverAttributes(host && !host.includes('://') ? `https://${host}` : host),
      ...queryParameters(call, ['filter', 'topK', 'query']),
    };
  },
  [
    { method: ['upsert', 'upsertRecords'], describe: batch('records') },
    { method: 'upsertDocuments', operation: 'upsert', describe: batch('documents') },
    { method: 'updateDocuments', operation: 'update', describe: batch('documents') },
    { method: 'update' },
    { method: ['deleteMany', 'deleteDocuments'], operation: 'delete', describe: batch('ids') },
    { method: ['deleteOne', 'deleteAll'], operation: 'delete' },
    { method: 'query', rows: ({ matches }) => count(matches) },
    { method: 'searchDocuments', operation: 'search', rows: ({ matches }) => count(matches) },
    { method: 'searchRecords', rows: ({ result }) => count(result?.hits) },
    {
      method: ['fetch', 'fetchByMetadata'],
      rows: ({ records }) => Object.keys(records ?? {}).length,
    },
    {
      method: 'fetchDocuments',
      operation: 'fetch',
      rows: ({ documents }) => Object.keys(documents ?? {}).length,
    },
  ]
);

const indexes = databasePatches(
  'pinecone',
  'Pinecone.prototype',
  ({ params }) => ({ [ATTR_DB_COLLECTION_NAME]: text(params) ?? text(params.name) }),
  [{ method: ['createIndex', 'createIndexForModel', 'deleteIndex'] }]
);

export default defineIntegration('pinecone', [
  { name: '@pinecone-database/pinecone', patches: [...data, ...indexes] },
]);
