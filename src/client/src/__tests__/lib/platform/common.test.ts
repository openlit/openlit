jest.mock('@/lib/platform/clickhouse/migration-state', () => ({
  ensureClickhouseReady: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/lib/db-config', () => ({
  getDBConfigByUser: jest.fn(),
  getDBConfigById: jest.fn(),
  getDBConfigByIdInternal: jest.fn(),
  getDBConfigByIdForBackground: jest.fn(),
}));
jest.mock('@/lib/platform/clickhouse/clickhouse-client', () => ({
  __esModule: true,
  default: jest.fn(),
}));
jest.mock('@/utils/asaw', () => jest.fn());
jest.mock('@/lib/platform/openplait', () => ({
  executeOpenPlaitRead: jest.fn(),
}));

import { dataCollector, intelligenceDataCollector } from '@/lib/platform/common';
import createClickhousePool from '@/lib/platform/clickhouse/clickhouse-client';
import asaw from '@/utils/asaw';
import { executeOpenPlaitRead } from '@/lib/platform/openplait';

const mockDbConfig = { id: 'db-1', host: 'localhost', port: '8123' };

function makeClient(overrides: Partial<any> = {}) {
  return {
    query: jest.fn().mockResolvedValue({ json: jest.fn().mockResolvedValue([]) }),
    insert: jest.fn().mockResolvedValue({ query_id: 'qid' }),
    exec: jest.fn().mockResolvedValue({ query_id: 'qid' }),
    command: jest.fn().mockResolvedValue({ query_id: 'qid' }),
    ...overrides,
  };
}

beforeEach(() => {
  jest.resetAllMocks(); // Resets mockResolvedValueOnce queues between tests
});

describe('dataCollector', () => {
  describe('when DB config fetch fails', () => {
    it('returns err object when getDBConfigByUser fails', async () => {
      (asaw as jest.Mock).mockResolvedValue(['Connection error', null]);
      const result = await dataCollector({ query: 'SELECT 1' });
      expect(result.err).toBe('Connection error');
      expect(result.data).toEqual([]);
    });

    it('uses getDBConfigByIdForBackground when dbConfigId is provided', async () => {
      (asaw as jest.Mock).mockResolvedValue(['DB config error', null]);
      const result = await dataCollector({ query: 'SELECT 1' }, 'query', 'db-config-id');
      expect(result.err).toBe('DB config error');
    });
  });

  describe('query mode', () => {
    it('returns error when no query provided', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient]);

      const result = await dataCollector({}, 'query');
      expect(result.err).toBe('No query specified!');
    });

    it('does not acquire the legacy pool for read queries', async () => {
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, []]);

      const result = await dataCollector({ query: 'SELECT 1' });
      expect(result).toEqual({ err: null, data: [] });
      expect(createClickhousePool).not.toHaveBeenCalled();
      expect(executeOpenPlaitRead).toHaveBeenCalledWith({
        query: 'SELECT 1',
        dbConfig: mockDbConfig,
      });
    });

    it('returns OpenPlait execution errors', async () => {
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce(['query failed', null]);

      const result = await dataCollector({ query: 'SELECT 1' });
      expect(result.err).toBe('query failed');
      expect(result.data).toEqual([]);
    });

    it('executes query and returns json data on success', async () => {
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, [{ col: 1 }]]);

      const result = await dataCollector({ query: 'SELECT 1' });
      expect(result.data).toEqual([{ col: 1 }]);
      expect(result.err).toBeNull();
    });

    it('applies readonly setting when enable_readonly is true', async () => {
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, []]);

      const result = await dataCollector({ query: 'SELECT 1', enable_readonly: true });
      expect(result.data).toEqual([]);
    });

    it('returns error fallback when client.query call fails', async () => {
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce(['query failed', null]);

      const result = await dataCollector({ query: 'SELECT 1' });
      expect(result.err).toBeTruthy();
    });
  });

  describe('client acquisition failures (native ClickHouse path)', () => {
    it('returns the error when clickhousePool.acquire() fails', async () => {
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce(['acquire failed', null]);

      const result = await dataCollector({ table: 'test_table', values: [{ col: 1 }] }, 'insert');
      expect(result.err).toBe('acquire failed');
      expect(result.data).toEqual([]);
    });

    it('returns the error when the config cannot build a client', async () => {
      (createClickhousePool as jest.Mock).mockImplementation(() => {
        throw new Error('ClickHouse URL is malformed.');
      });
      (asaw as jest.Mock).mockResolvedValueOnce([null, mockDbConfig]);

      const result = await dataCollector({}, 'ping');
      expect(result.err).toBe('ClickHouse Query Error: ClickHouse URL is malformed.');
      expect(result.data).toEqual([]);
    });

    it('returns an unavailable-client error when acquire resolves without a client', async () => {
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, null]);

      const result = await dataCollector({ table: 'test_table', values: [{ col: 1 }] }, 'insert');
      expect(result.err).toBe('Clickhouse client is not available!');
      expect(result.data).toEqual([]);
    });
  });

  describe('insert mode', () => {
    it('returns error when no table provided', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient]);

      const result = await dataCollector({ values: [{ col: 1 }] }, 'insert');
      expect(result.err).toBe('No table specified!');
    });

    it('performs insert and returns data on success', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      const insertResult = { query_id: 'qid-123' };
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, insertResult]); // client.insert succeeds

      const result = await dataCollector({ table: 'test_table', values: [{ col: 1 }] }, 'insert');
      expect(result.data).toBe(insertResult);
    });

    it('includes clickhouse_settings in insert params when provided', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, { query_id: 'qid' }]);

      await dataCollector(
        { table: 'test_table', values: [{ col: 1 }], clickhouse_settings: { async_insert: '1' } as any },
        'insert'
      );
      const callArg = mockClient.insert.mock.calls[0][0];
      expect(callArg.clickhouse_settings).toEqual({ async_insert: '1' });
    });

    it('returns error fallback when insert fails', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce(['insert failed', null]);

      const result = await dataCollector({ table: 'test_table', values: [{ col: 1 }] }, 'insert');
      expect(result.err).toBeTruthy();
    });
  });

  describe('exec mode', () => {
    it('returns error when no query provided', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient]);

      const result = await dataCollector({}, 'exec');
      expect(result.err).toBe('No query specified!');
    });

    it('performs exec and returns data on success', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      const execResult = { query_id: 'exec-qid', stream: { resume: jest.fn() } };
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, execResult]);

      const result = await dataCollector({ query: 'CREATE TABLE t (c UInt8)' }, 'exec');
      expect(result.data).toBe(execResult);
    });

    it('drains the exec response so a reused client keeps its socket', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      const resume = jest.fn();
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, { query_id: 'q', stream: { resume } }]);

      await dataCollector({ query: 'CREATE TABLE t (c UInt8)' }, 'exec');

      expect(resume).toHaveBeenCalledTimes(1);
      expect(mockPool.release).toHaveBeenCalledWith(mockClient);
    });

    it('returns error fallback when exec fails', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce(['exec failed', null]);

      const result = await dataCollector({ query: 'CREATE TABLE t (c UInt8)' }, 'exec');
      expect(result.err).toBeTruthy();
    });
  });

  describe('command mode', () => {
    it('returns error when no query provided', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient]);

      const result = await dataCollector({}, 'command');
      expect(result.err).toBe('No query specified!');
    });

    it('returns success message when command result has query_id', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, { query_id: 'cmd-qid' }]);

      const result = await dataCollector({ query: 'DROP TABLE IF EXISTS t' }, 'command');
      expect(result.data).toBe('Query executed successfully!');
    });

    it('returns error fallback when command result has no query_id', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, {}]); // no query_id

      const result = await dataCollector({ query: 'DROP TABLE IF EXISTS t' }, 'command');
      expect(result.err).toBeTruthy();
    });
  });

  describe('error handling', () => {
    it('returns ClickHouse error when createClickhousePool throws', async () => {
      (asaw as jest.Mock).mockResolvedValue([null, mockDbConfig]);
      (createClickhousePool as jest.Mock).mockImplementation(() => {
        throw new Error('Connection refused');
      });

      const result = await dataCollector(
        { table: 'test_table', values: [{ col: 1 }] },
        'insert'
      );
      expect(result.err).toContain('ClickHouse Query Error');
      expect(result.err).toContain('Connection refused');
    });
  });

  describe('ping mode', () => {
    it('closes the ping result so a reused client keeps its socket', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      const close = jest.fn();
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, { close }]);

      const result = await dataCollector({}, 'ping');

      expect(result.data).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      expect(mockPool.release).toHaveBeenCalledWith(mockClient);
    });

    it('passes the abort signal to the ping query', async () => {
      const mockClient = makeClient();
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce([null, { close: jest.fn() }]);
      const controller = new AbortController();

      await dataCollector({ abort_signal: controller.signal }, 'ping');

      expect(mockClient.query).toHaveBeenCalledWith({
        query: 'SELECT 1',
        abort_signal: controller.signal,
      });
    });

    it('returns err when ping query fails', async () => {
      const mockClient = makeClient({
        query: jest.fn().mockResolvedValue(null),
      });
      const mockPool = { acquire: jest.fn(), release: jest.fn() };
      (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
      (asaw as jest.Mock)
        .mockResolvedValueOnce([null, mockDbConfig])
        .mockResolvedValueOnce([null, mockClient])
        .mockResolvedValueOnce(['ping failed', null]);

      const result = await dataCollector({ query: 'SELECT 1' }, 'ping');
      expect(result.err).toBe('ping failed');
    });
  });
});

describe('intelligenceDataCollector', () => {
  it('uses the native ClickHouse client instead of OpenPlait for intelligence reads', async () => {
    const json = jest.fn();
    const resultSet = { json };
    const mockClient = makeClient({ query: jest.fn().mockResolvedValue(resultSet) });
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([null, resultSet])
      .mockResolvedValueOnce([null, [{ total: 1 }]]);

    const result = await intelligenceDataCollector({ query: 'SELECT count() AS total FROM openlit_agents_summary' });

    expect(result).toEqual({ err: null, data: [{ total: 1 }] });
    expect(createClickhousePool).toHaveBeenCalledWith(mockDbConfig);
    expect(mockClient.query).toHaveBeenCalled();
    expect(executeOpenPlaitRead).not.toHaveBeenCalled();
    expect(mockPool.release).toHaveBeenCalledWith(mockClient);
  });

  it('returns an error when no query is provided (native query mode does not early-return through OpenPlait)', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient]);

    const result = await intelligenceDataCollector({}, 'query');

    expect(result.err).toBe('No query specified!');
    expect(executeOpenPlaitRead).not.toHaveBeenCalled();
  });

  it('applies readonly clickhouse_settings on the native query when enable_readonly is true', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([null, { json: jest.fn().mockResolvedValue([{ total: 2 }]) }])
      .mockResolvedValueOnce([null, [{ total: 2 }]]);

    await intelligenceDataCollector({ query: 'SELECT 1', enable_readonly: true });

    const callArg = mockClient.query.mock.calls[0][0];
    expect(callArg.clickhouse_settings).toEqual({ max_execution_time: 60, readonly: '1' });
  });

  it('retries without the execution limit for a readonly database user', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([{ code: '164' }, null])
      .mockResolvedValueOnce([null, { json: jest.fn().mockResolvedValue([{ total: 2 }]) }])
      .mockResolvedValueOnce([null, [{ total: 2 }]]);

    const result = await intelligenceDataCollector({ query: 'SELECT 1', enable_readonly: true });

    expect(result).toEqual({ err: null, data: [{ total: 2 }] });
    expect(mockClient.query).toHaveBeenCalledTimes(2);
    expect(mockClient.query.mock.calls[0][0].clickhouse_settings.max_execution_time).toBe(60);
    expect(mockClient.query.mock.calls[1][0].clickhouse_settings).toEqual({ readonly: '1' });
  });

  it('does not retry other query errors', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([{ code: '159' }, null]);

    await intelligenceDataCollector({ query: 'SELECT 1' });

    expect(mockClient.query).toHaveBeenCalledTimes(1);
  });

  it('bounds every direct read with a server-side execution limit', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([null, { json: jest.fn() }])
      .mockResolvedValueOnce([null, []]);

    await intelligenceDataCollector({ query: 'SELECT 1' });

    expect(mockClient.query.mock.calls[0][0].clickhouse_settings).toEqual({
      max_execution_time: 60,
    });
  });

  it('lets a caller raise the limit while enable_readonly still applies', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([null, { json: jest.fn() }])
      .mockResolvedValueOnce([null, []]);

    await intelligenceDataCollector({
      query: 'SELECT 1',
      enable_readonly: true,
      clickhouse_settings: { max_execution_time: 120 },
    });

    expect(mockClient.query.mock.calls[0][0].clickhouse_settings).toEqual({
      max_execution_time: 120,
      readonly: '1',
    });
  });

  it('does not bound mutations, which can legitimately run long', async () => {
    const mockClient = makeClient();
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([null, { query_id: 'q' }]);

    await intelligenceDataCollector({ query: 'OPTIMIZE TABLE t' }, 'command');

    expect(mockClient.command.mock.calls[0][0]).toEqual({ query: 'OPTIMIZE TABLE t' });
  });

  it('defaults to an empty data array when the native query resolves without rows', async () => {
    const mockClient = makeClient({
      query: jest.fn().mockResolvedValue({ json: jest.fn().mockResolvedValue(null) }),
    });
    const mockPool = { acquire: jest.fn(), release: jest.fn() };
    (createClickhousePool as jest.Mock).mockReturnValue(mockPool);
    (asaw as jest.Mock)
      .mockResolvedValueOnce([null, mockDbConfig])
      .mockResolvedValueOnce([null, mockClient])
      .mockResolvedValueOnce([null, { json: jest.fn().mockResolvedValue(null) }])
      .mockResolvedValueOnce([null, null]);

    const result = await intelligenceDataCollector({ query: 'SELECT 1' });

    expect(result).toEqual({ err: null, data: [] });
  });
});
