/** Qdrant: collections, points and queries. */
import {
  ATTR_DB_COLLECTION_NAME,
  ATTR_DB_OPERATION_BATCH_SIZE,
} from '@opentelemetry/semantic-conventions';
import { batchSize, count, databasePatches, queryParameters, serverAttributes } from '../database';
import { defineIntegration, type Call } from '../integration';

const batch =
  (name: string) =>
  ({ args }: Call) => ({ [ATTR_DB_OPERATION_BATCH_SIZE]: batchSize(args[1]?.[name]) });
const points = (response: any) => count(response?.points);
const sum = (groups: any[], read: (group: any) => number | undefined) =>
  groups.reduce((total, group) => total + (read(group) ?? 0), 0);

export default defineIntegration('qdrant', [
  {
    name: '@qdrant/js-client-rest',
    patches: databasePatches(
      'qdrant',
      'QdrantClient.prototype',
      (call) => ({
        [ATTR_DB_COLLECTION_NAME]: call.args[0],
        ...serverAttributes(call.instance._restUri),
        ...queryParameters({ ...call, params: call.args[1] }, ['filter', 'limit']),
      }),
      [
        { method: ['createCollection', 'deleteCollection', 'count', 'setPayload'] },
        { method: ['upsert', 'updateVectors', 'delete'], describe: batch('points') },
        { method: 'deleteVectors', describe: batch('points') },
        { method: 'batchUpdate', operation: 'batch_update_points', describe: batch('operations') },
        { method: ['retrieve', 'search'], rows: count },
        { method: 'scroll', rows: points },
        { method: 'query', operation: 'query_points', rows: points },
        { method: 'facet', rows: ({ hits }) => count(hits) },
        {
          method: 'queryBatch',
          operation: 'query_batch_points',
          describe: batch('searches'),
          rows: (responses) => sum(responses, points),
        },
        {
          method: 'queryGroups',
          operation: 'query_points_groups',
          rows: ({ groups }) => sum(groups, ({ hits }) => count(hits)),
        },
      ]
    ),
  },
]);
