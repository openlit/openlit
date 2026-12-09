jest.mock('@/lib/platform/common', () => ({
  dataCollector: jest.fn().mockResolvedValue({ data: [] }),
  intelligenceDataCollector: jest.fn().mockResolvedValue({ data: [] }),
}));
jest.mock('@/lib/prisma', () => ({
  __esModule: true,
  default: {
    clickhouseMigrations: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
  },
}));
jest.mock('@/lib/db-config', () => ({
  getDBConfigByIdInternal: jest.fn().mockResolvedValue({ id: 'db-1' }),
  getDBConfigByUser: jest.fn(),
}));
jest.mock('@/utils/log', () => ({ consoleLog: jest.fn() }));

import CreateProvidersMigration from '@/clickhouse/migrations/create-providers-migration';
import { dataCollector, intelligenceDataCollector } from '@/lib/platform/common';
import prisma from '@/lib/prisma';
import { getDBConfigByIdInternal } from '@/lib/db-config';
import {
  OPENLIT_OPENGROUND_CONFIG_TABLE_NAME,
  OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME,
} from '@/lib/platform/openground/table-details';
import {
  OPENLIT_PROVIDERS_TABLE_NAME,
  OPENLIT_PROVIDER_MODELS_TABLE_NAME,
} from '@/lib/platform/providers/table-details';

function executedQueries(): string[] {
  return (dataCollector as jest.Mock).mock.calls.map(([arg]) => String(arg.query ?? ''));
}

function legacyReads(table: string): string[] {
  return executedQueries().filter((q) => new RegExp(`FROM ${table}\\b`).test(q));
}

const COPY_TARGET: Record<string, string> = {
  [OPENLIT_OPENGROUND_CONFIG_TABLE_NAME]: OPENLIT_PROVIDERS_TABLE_NAME,
  [OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME]: OPENLIT_PROVIDER_MODELS_TABLE_NAME,
};

// A copy reads the legacy table, inserts into its provider table and skips
// rows an earlier attempt already copied.
function legacyCopies(table: string): string[] {
  const target = COPY_TARGET[table];
  return legacyReads(table).filter(
    (q) =>
      new RegExp(`INSERT INTO ${target}\\b`).test(q) &&
      new RegExp(`id NOT IN \\(SELECT id FROM ${target}\\)`).test(q)
  );
}

function failCopyOf(table: string, err: unknown) {
  (dataCollector as jest.Mock).mockImplementation(async ({ query }) =>
    String(query ?? '').includes(`FROM ${table}`) ? { err } : { data: [] }
  );
}

describe('CreateProvidersMigration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({ data: [] });
    (dataCollector as jest.Mock).mockResolvedValue({ data: [] });
  });

  it('runs at startup without a signed-in user when given a database config id', async () => {
    const result = await CreateProvidersMigration('db-1');

    expect(getDBConfigByIdInternal).toHaveBeenCalledWith({ id: 'db-1' });
    expect(result).toEqual({ data: 'Providers migration successful' });
    expect(prisma.clickhouseMigrations.create).toHaveBeenCalled();
  });

  it('creates the models table with cached-token price columns', async () => {
    await CreateProvidersMigration('db-1');

    const modelsTable = executedQueries().find((q) =>
      /CREATE TABLE IF NOT EXISTS \S*provider_models/.test(q)
    );
    expect(modelsTable).toContain('cache_read_price_per_m_token Float64 DEFAULT 0');
    expect(modelsTable).toContain('cache_creation_price_per_m_token Float64 DEFAULT 0');
  });

  it('copies only the openground config table on a fresh install', async () => {
    // The openground migration runs first and creates the (empty) config
    // table; the custom-models table never exists on a fresh install.
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({
      data: [{ name: OPENLIT_OPENGROUND_CONFIG_TABLE_NAME }],
    });

    const result = await CreateProvidersMigration('db-1');

    const lookup = (intelligenceDataCollector as jest.Mock).mock.calls[0][0].query;
    expect(lookup).toContain('system.tables');
    expect(legacyCopies(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(1);
    expect(legacyReads(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(0);
    expect(result).toEqual({ data: 'Providers migration successful' });
  });

  it('reads no legacy table when neither exists', async () => {
    const result = await CreateProvidersMigration('db-1');

    expect(legacyReads(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(0);
    expect(legacyReads(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(0);
    expect(result).toEqual({ data: 'Providers migration successful' });
  });

  it('copies only the legacy tables that exist', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({
      data: [{ name: OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME }],
    });

    await CreateProvidersMigration('db-1');

    expect(legacyReads(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(0);
    expect(legacyCopies(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
  });

  it('copies both legacy tables into their provider tables on an upgraded install', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({
      data: [
        { name: OPENLIT_OPENGROUND_CONFIG_TABLE_NAME },
        { name: OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME },
      ],
    });

    await CreateProvidersMigration('db-1');

    expect(legacyCopies(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(1);
    expect(legacyCopies(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
  });

  it('fails without recording success when an existing legacy table cannot be copied', async () => {
    // Recording success would let the next migration drop the legacy table
    // and lose the rows that were not copied.
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({
      data: [{ name: OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME }],
    });
    failCopyOf(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME, 'boom');

    const result = await CreateProvidersMigration('db-1');

    expect(result).toHaveProperty('err');
    expect(prisma.clickhouseMigrations.create).not.toHaveBeenCalled();
  });

  it('falls back to attempting both copies when the table lookup fails', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({ err: 'no access', data: [] });

    const result = await CreateProvidersMigration('db-1');

    expect(legacyCopies(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(1);
    expect(legacyCopies(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
    expect(result).toEqual({ data: 'Providers migration successful' });
  });

  it('falls back to attempting both copies when the table lookup rejects', async () => {
    (intelligenceDataCollector as jest.Mock).mockRejectedValue(new Error('config lookup failed'));

    const result = await CreateProvidersMigration('db-1');

    expect(legacyCopies(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(1);
    expect(legacyCopies(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
    expect(result).toEqual({ data: 'Providers migration successful' });
  });

  it('skips a missing legacy table during the fallback copy', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({ err: 'no access', data: [] });
    failCopyOf(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME, {
      code: '60',
      type: 'UNKNOWN_TABLE',
      message: 'Table default.openlit_openground_custom_models does not exist.',
    });

    const result = await CreateProvidersMigration('db-1');

    expect(result).toEqual({ data: 'Providers migration successful' });
  });

  it('fails the fallback copy on errors other than a missing table', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({ err: 'no access', data: [] });
    failCopyOf(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME, 'ClickHouse Query Error: timeout');

    const result = await CreateProvidersMigration('db-1');

    expect(result).toHaveProperty('err');
    expect(prisma.clickhouseMigrations.create).not.toHaveBeenCalled();
  });
});
