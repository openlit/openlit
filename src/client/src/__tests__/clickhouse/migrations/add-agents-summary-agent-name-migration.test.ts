jest.mock('@/clickhouse/migrations/migration-helper', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue({ migrationExist: false, queriesRun: true }),
}));

import migrationHelper from '@/clickhouse/migrations/migration-helper';
import AddAgentsSummaryAgentNameMigration from '@/clickhouse/migrations/add-agents-summary-agent-name-migration';

describe('AddAgentsSummaryAgentNameMigration', () => {
  it('adds an agent_name column that defaults existing rows to service-level', async () => {
    const result = await AddAgentsSummaryAgentNameMigration('db-1');

    const { queries, databaseConfigId, clickhouseMigrationId } = (migrationHelper as jest.Mock).mock.calls[0][0];
    expect(databaseConfigId).toBe('db-1');
    expect(clickhouseMigrationId).toBe('add-agents-summary-agent-name');
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('ALTER TABLE openlit_agents_summary');
    expect(queries[0]).toContain("ADD COLUMN IF NOT EXISTS agent_name String DEFAULT ''");
    expect(result).toEqual({ migrationExist: false, queriesRun: true });
  });
});
