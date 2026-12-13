const mockMigration = jest.fn();

const MIGRATION_MODULES = [
  "@/clickhouse/migrations/create-prompt-migration",
  "@/clickhouse/migrations/create-vault-migration",
  "@/clickhouse/migrations/create-evaluation-migration",
  "@/clickhouse/migrations/create-evaluation-type-defaults-migration",
  "@/clickhouse/migrations/create-cron-log-migration",
  "@/clickhouse/migrations/create-custom-dashboards-migration",
  "@/clickhouse/migrations/create-openground-migration",
  "@/clickhouse/migrations/create-rule-engine-migration",
  "@/clickhouse/migrations/create-controller-migration",
  "@/clickhouse/migrations/create-chat-migration",
  "@/clickhouse/migrations/create-agents-summary-migration",
  "@/clickhouse/migrations/create-agent-versions-migration",
  "@/clickhouse/migrations/alter-controller-mode-migration",
  "@/clickhouse/migrations/add-controller-resource-attrs-migration",
  "@/clickhouse/migrations/add-controller-workload-key-migration",
  "@/clickhouse/migrations/add-controller-sdk-actions-migration",
  "@/clickhouse/migrations/add-controller-ttl-migration",
  "@/clickhouse/migrations/add-controller-cluster-id-migration",
  "@/clickhouse/migrations/update-controller-actions-ttl-migration",
  "@/clickhouse/migrations/generalize-controller-desired-states-migration",
  "@/clickhouse/migrations/add-controller-skipping-indexes-migration",
  "@/clickhouse/migrations/create-providers-migration",
  "@/clickhouse/migrations/add-provider-models-cache-prices-migration",
  "@/clickhouse/migrations/create-provider-metadata-migration",
  "@/clickhouse/migrations/drop-legacy-openground-tables-migration",
  "@/clickhouse/migrations/seed-orcarouter-provider-migration",
  "@/clickhouse/migrations/seed-typesafe-provider-migration",
  "@/clickhouse/migrations/add-openai-compatible-provider-migration",
  "@/clickhouse/migrations/seed-google-media-models-migration",
  "@/clickhouse/migrations/seed-atlascloud-provider-migration",
  "@/clickhouse/migrations/seed-runcrate-provider-migration",
  "@/clickhouse/migrations/seed-wowrouter-provider-migration",
  "@/clickhouse/migrations/encrypt-vault-values-migration",
  "@/clickhouse/migrations/add-chat-conversation-type-migration",
  "@/clickhouse/migrations/add-chat-message-model-attribution-migration",
  "@/clickhouse/migrations/create-trace-analysis-migration",
  "@/clickhouse/migrations/create-otter-runs-migration",
  "@/clickhouse/migrations/add-agents-summary-skip-indexes-migration",
  "@/clickhouse/migrations/optimize-agent-tables-storage-migration",
  "@/clickhouse/migrations/add-coding-agent-summary-fields-migration",
  "@/clickhouse/migrations/create-coding-agents-audit-migration",
  "@/clickhouse/migrations/add-coding-agent-loc-summary-fields-migration",
  "@/clickhouse/migrations/add-agents-summary-agent-name-migration",
  "@/clickhouse/migrations/create-telemetry-rollups-migration",
  "@/clickhouse/migrations/alter-telemetry-rollups-dimensions-migration",
  "@/clickhouse/migrations/drop-vcs-migration",
  "@/clickhouse/migrations/backfill-otel-tenant-environment-migration",
];

describe("ClickHouse migration orchestration", () => {
  beforeEach(() => {
    jest.resetModules();
    mockMigration.mockReset();
    for (const moduleName of MIGRATION_MODULES) {
      jest.doMock(moduleName, () => ({
        __esModule: true,
        default: mockMigration,
      }));
    }
  });

  it("rejects when a migration reports partially failed queries", async () => {
    mockMigration.mockResolvedValue({ migrationExist: true });
    mockMigration.mockResolvedValueOnce({
      migrationExist: false,
      queriesRun: false,
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "create-prompt" failed',
    );
    // All independent creates may already be in flight, but dependent
    // groups must not start after the failed group completes.
    expect(mockMigration).toHaveBeenCalledTimes(12);
  });

  it("rejects when a migration returns no result", async () => {
    let callCount = 0;
    mockMigration.mockImplementation(async () => {
      callCount += 1;
      // Group 1 is 12 parallel creates; the first sequential migration is
      // add-controller-cluster-id's predecessor, alter-controller-mode.
      if (callCount === 13) return undefined;
      return { migrationExist: true };
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "alter-controller-mode" failed: the migration did not report successful completion',
    );
    expect(mockMigration).toHaveBeenCalledTimes(13);
  });

  it("rejects when the OrcaRouter seed fails and does not continue", async () => {
    let callCount = 0;
    mockMigration.mockImplementation(async () => {
      callCount += 1;
      // 12 independent creates + 9 controller schema steps + create-providers
      // + cache-prices + 2 parallel provider-group migrations + seed.
      if (callCount === 26) return { err: "seed failed" };
      return { migrationExist: true };
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "seed-orcarouter-provider" failed: seed failed',
    );
    expect(mockMigration).toHaveBeenCalledTimes(26);
  });

  it("rejects when the TypeSafe seed fails and does not continue", async () => {
    let callCount = 0;
    mockMigration.mockImplementation(async () => {
      callCount += 1;
      // Same prefix as OrcaRouter seed, then seed-typesafe-provider.
      if (callCount === 27) return { err: "seed failed" };
      return { migrationExist: true };
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "seed-typesafe-provider" failed: seed failed',
    );
    expect(mockMigration).toHaveBeenCalledTimes(27);
  });

  it("seeds Google media models after the provider seeds and stops if it fails", async () => {
    let callCount = 0;
    mockMigration.mockImplementation(async () => {
      callCount += 1;
      // TypeSafe seed (27), openai-compatible provider (28), then this seed.
      if (callCount === 29) return { err: "seed failed" };
      return { migrationExist: true };
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "seed-google-media-models" failed: seed failed',
    );
    expect(mockMigration).toHaveBeenCalledTimes(29);
  });

  it("seeds Atlas Cloud after Google media models and stops if it fails", async () => {
    let callCount = 0;
    mockMigration.mockImplementation(async () => {
      callCount += 1;
      // Google media models seed (29), then seed-atlascloud-provider.
      if (callCount === 30) return { err: "seed failed" };
      return { migrationExist: true };
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "seed-atlascloud-provider" failed: seed failed',
    );
    expect(mockMigration).toHaveBeenCalledTimes(30);
  });

  it("seeds Runcrate after Atlas Cloud and stops if it fails", async () => {
    let callCount = 0;
    mockMigration.mockImplementation(async () => {
      callCount += 1;
      // Atlas Cloud seed (30), then seed-runcrate-provider.
      if (callCount === 31) return { err: "seed failed" };
      return { migrationExist: true };
    });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "seed-runcrate-provider" failed: seed failed',
    );
    expect(mockMigration).toHaveBeenCalledTimes(31);
  });

  it("seeds WowRouter after Runcrate and stops if it fails", async () => {
    // Distinct mock for the WowRouter seed so a mis-wired module (e.g. the
    // orchestration calling another seed in its place) cannot pass unnoticed.
    const mockWowRouterSeed = jest.fn(async () => ({ err: "seed failed" }));
    jest.doMock("@/clickhouse/migrations/seed-wowrouter-provider-migration", () => ({
      __esModule: true,
      default: mockWowRouterSeed,
    }));
    mockMigration.mockResolvedValue({ migrationExist: true });

    const { default: migrations } = await import("@/clickhouse/migrations");

    await expect(migrations("db-1")).rejects.toThrow(
      'ClickHouse migration "seed-wowrouter-provider" failed: seed failed',
    );
    expect(mockWowRouterSeed).toHaveBeenCalledTimes(1);
    expect(mockWowRouterSeed).toHaveBeenCalledWith("db-1");
    // 31 shared-mock migrations run before the WowRouter seed; nothing after.
    expect(mockMigration).toHaveBeenCalledTimes(31);
  });
});
