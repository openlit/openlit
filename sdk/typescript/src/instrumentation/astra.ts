/** Astra DB: collections and tables of the Data API. */
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_NAMESPACE,
  ATTR_DB_OPERATION_BATCH_SIZE,
} from '@opentelemetry/semantic-conventions';
import { text } from '../chat';
import { batchSize, count, databasePatches, queryParameters, serverAttributes } from '../database';
import { defineIntegration, type Call } from '../integration';

const describe = (target: any) => ({
  [ATTR_DB_COLLECTION_NAME]: target?.name,
  [ATTR_DB_NAMESPACE]: target?.keyspace,
  ...serverAttributes(target?._httpClient?.baseUrl),
});
const foundOne = (document: unknown) => (document == null ? 0 : 1);

const queries = (on: string) =>
  databasePatches(
    'astra',
    on,
    (call) => ({
      ...describe(call.instance),
      ...queryParameters({ ...call, params: { filter: call.args[0], ...call.args.at(-1) } }, [
        'filter',
        'limit',
      ]),
    }),
    [
      {
        method: 'insertMany',
        describe: ({ params }) => ({ [ATTR_DB_OPERATION_BATCH_SIZE]: batchSize(params) }),
      },
      {
        method: ['insertOne', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'],
      },
      { method: ['countDocuments', 'estimatedDocumentCount'] },
      {
        method: ['findOne', 'findOneAndReplace', 'findOneAndUpdate', 'findOneAndDelete'],
        rows: foundOne,
      },
      { method: 'distinct', rows: count },
    ]
  );

/**
 * `find()` only makes a cursor. The database is called when a page is read, so each
 * page is one operation, however the app goes through the cursor.
 */
const pages = (cursor: string, operation: string) =>
  databasePatches('astra', `${cursor}.prototype`, ({ instance }) => describe(instance.dataSource), [
    {
      method: '_fetchNextPage',
      operation,
      rows: ([page]) => count(page?.result),
    },
  ]);

const schema = databasePatches(
  'astra',
  'Db.prototype',
  ({ instance, params, args }: Call) => ({
    ...describe(instance),
    [ATTR_DB_COLLECTION_NAME]: text(params),
    [ATTR_DB_NAMESPACE]: text(args[1]?.keyspace) ?? instance.keyspace,
  }),
  [{ method: ['createCollection', 'createTable', 'dropCollection', 'dropTable'] }]
);

export default defineIntegration('astra', [
  {
    name: '@datastax/astra-db-ts',
    patches: [
      ...queries('Collection.prototype'),
      ...queries('Table.prototype'),
      ...pages('FindCursor', 'find'),
      ...pages('FindAndRerankCursor', 'find_and_rerank'),
      ...schema,
    ],
  },
]);
