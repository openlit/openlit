import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertAttributes,
  assertFailed,
  metricNames,
  metricPoints,
  mockApi,
  onlySpan,
  require,
  spans,
} from '../harness.mjs';

const api = await mockApi();
const port = Number(new URL(api.url).port);
const database = (system, operation, collection, rest) => ({
  'db.system.name': system,
  'db.operation.name': operation,
  'db.collection.name': collection,
  ...rest,
});

describe('Chroma', () => {
  const { ChromaClient } = require('chromadb');
  const embeddingFunction = { name: 'test', generate: async (texts) => texts.map(() => [0.1]) };
  api.answers = (path) => {
    if (path.endsWith('/collections')) {
      return { id: 'c-1', name: 'docs', tenant: 'acme', database: 'prod', configuration_json: {} };
    }
    if (path.endsWith('/query')) {
      return { ids: [['a', 'b'], ['c']], distances: null, include: [], documents: null };
    }
    if (path.includes('pre-flight')) return { max_batch_size: 100 };
    return path.includes('auth') ? { tenant: 'acme', databases: ['prod'] } : {};
  };

  it('records a collection and what is done with it', async () => {
    const client = new ChromaClient({
      host: '127.0.0.1',
      port,
      tenant: 'acme',
      database: 'prod',
    });
    const docs = await client.createCollection({ name: 'docs', embeddingFunction });
    await docs.add({ ids: ['a', 'b'], embeddings: [[1], [2]], documents: ['x', 'y'] });
    await docs.query({ queryTexts: ['one', 'two'], nResults: 2 });
    const [create, add, query] = spans();
    assert.equal(spans().length, 3);
    assert.equal(create.name, 'create_collection docs');
    assertAttributes(create, database('chroma', 'create_collection', 'docs'));
    assertAttributes(
      add,
      database('chroma', 'add', 'docs', { 'db.namespace': 'prod', 'db.operation.batch.size': 2 })
    );
    assertAttributes(
      query,
      database('chroma', 'query', 'docs', {
        'db.response.returned_rows': 3,
        'server.address': '127.0.0.1',
        'server.port': port,
      })
    );
    assert.equal(query.kind, 2);
    assert.ok((await metricNames()).has('db.client.operation.duration'));
  });
});

describe('Pinecone', () => {
  const { Pinecone } = require('@pinecone-database/pinecone');

  it('records an index, wherever it was opened', async () => {
    api.answers = (path) =>
      path.includes('query') ? { matches: [{ id: 'a', score: 0.5 }], namespace: 'n' } : {};
    const index = new Pinecone({ apiKey: 'test' }).index({ name: 'docs', host: api.url });
    const space = index.namespace('n');
    await space.upsert({ records: [1, 2].map((id) => ({ id: `${id}`, values: [0.1] })) });
    await space.query({ vector: [0.1], topK: 3 });
    const [upsert, query] = spans();
    assertAttributes(
      upsert,
      database('pinecone', 'upsert', 'docs', { 'db.namespace': 'n', 'db.operation.batch.size': 2 })
    );
    assertAttributes(
      query,
      database('pinecone', 'query', 'docs', {
        'db.response.returned_rows': 1,
        'server.address': '127.0.0.1',
      })
    );
  });
});

describe('Qdrant', () => {
  const { QdrantClient } = require('@qdrant/js-client-rest');

  it('records queries and failures', async () => {
    const client = new QdrantClient({ url: api.url, checkCompatibility: false });
    api.answers = () => ({ status: 'ok', time: 0, result: { points: [{ id: 1 }, { id: 2 }] } });
    await client.query('docs', { query: [0.1], limit: 2 });
    assertAttributes(
      onlySpan(),
      database('qdrant', 'query_points', 'docs', {
        'db.response.returned_rows': 2,
        'server.address': '127.0.0.1',
        'server.port': port,
      })
    );
    api.answers = () => ({ status: 404, body: { status: { error: 'gone' } } });
    await assert.rejects(client.upsert('docs', { points: [{ id: 1, vector: [1] }] }));
    const failed = spans()[1];
    assertFailed(failed, failed.attributes['error.type'], /./);
    const labels = { 'error.type': failed.attributes['error.type'] };
    const [duration] = await metricPoints('db.client.operation.duration', labels);
    assert.equal(duration.attributes['db.operation.name'], failed.attributes['db.operation.name']);
    assert.deepEqual(
      duration.value.buckets.boundaries,
      [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
    );
  });
});

describe('Astra', () => {
  const { DataAPIClient } = require('@datastax/astra-db-ts');

  it('records each page a cursor reads', async () => {
    const db = new DataAPIClient('token', { environment: 'other' }).db(api.url, {
      keyspace: 'shop',
    });
    const pages = [
      { documents: [{ _id: 1 }, { _id: 2 }], nextPageState: 'more' },
      { documents: [{ _id: 3 }], nextPageState: null },
    ];
    api.answers = () => ({ data: pages.shift() });
    const cursor = db.collection('docs').find({ kind: 'news' });
    assert.equal(spans().length, 0);
    assert.equal((await cursor.toArray()).length, 3);
    const found = spans();
    assert.deepEqual(
      found.map(({ attributes }) => attributes['db.response.returned_rows']),
      [2, 1]
    );
    assertAttributes(found[0], database('astra', 'find', 'docs', { 'db.namespace': 'shop' }));
  });

  it('records inserts', async () => {
    const db = new DataAPIClient('token', { environment: 'other' }).db(api.url, {
      keyspace: 'shop',
    });
    api.answers = () => ({ status: { insertedIds: [1, 2] } });
    await db.collection('docs').insertMany([{ a: 1 }, { a: 2 }], { ordered: true });
    assertAttributes(
      onlySpan(),
      database('astra', 'insert_many', 'docs', { 'db.operation.batch.size': 2 })
    );
  });
});

describe('Milvus', () => {
  const { MilvusClient } = require('@zilliz/milvus2-sdk-node');

  it('records a failed insert', async () => {
    const client = new MilvusClient({
      address: '127.0.0.1:19530',
      database: 'shop',
      __SKIP_CONNECT__: true,
    });
    // Refused before anything is sent.
    await assert.rejects(client.insert({ collection_name: 'docs', data: [] }));
    const span = onlySpan();
    assertAttributes(
      span,
      database('milvus', 'insert', 'docs', {
        'db.namespace': 'shop',
        'server.address': '127.0.0.1',
        'server.port': 19530,
      })
    );
    assert.equal(span.status.code, 2);
  });
});
