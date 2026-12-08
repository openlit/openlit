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

function executedQueries(): string[] {
  return (dataCollector as jest.Mock).mock.calls.map(([arg]) => String(arg.query ?? ''));
}

function legacyReads(table: string): string[] {
  return executedQueries().filter((q) => new RegExp(`FROM ${table}\\b`).test(q));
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

  it('does not read legacy openground tables on a fresh install', async () => {
    const result = await CreateProvidersMigration('db-1');

    const lookup = (intelligenceDataCollector as jest.Mock).mock.calls[0][0].query;
    expect(lookup).toContain('system.tables');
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
    expect(legacyReads(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
  });

  it('copies both legacy tables on an upgraded install', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({
      data: [
        { name: OPENLIT_OPENGROUND_CONFIG_TABLE_NAME },
        { name: OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME },
      ],
    });

    await CreateProvidersMigration('db-1');

    expect(legacyReads(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(1);
    expect(legacyReads(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
  });

  it('still finishes when a legacy copy fails', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({
      data: [{ name: OPENLIT_OPENGROUND_CONFIG_TABLE_NAME }],
    });
    (dataCollector as jest.Mock).mockImplementation(async ({ query }) =>
      String(query ?? '').includes(`FROM ${OPENLIT_OPENGROUND_CONFIG_TABLE_NAME}`)
        ? { err: 'boom' }
        : { data: [] }
    );

    const result = await CreateProvidersMigration('db-1');

    expect(result).toEqual({ data: 'Providers migration successful' });
  });

  it('falls back to attempting both copies when the table lookup fails', async () => {
    (intelligenceDataCollector as jest.Mock).mockResolvedValue({ err: 'no access', data: [] });

    const result = await CreateProvidersMigration('db-1');

    expect(legacyReads(OPENLIT_OPENGROUND_CONFIG_TABLE_NAME)).toHaveLength(1);
    expect(legacyReads(OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME)).toHaveLength(1);
    expect(result).toEqual({ data: 'Providers migration successful' });
  });
});
