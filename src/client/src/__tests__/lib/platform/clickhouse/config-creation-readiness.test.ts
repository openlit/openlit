// Saving a new database config runs its migrations through the real
// migration helper and a real seed migration. Only Prisma, the session and
// the ClickHouse transport are mocked.
const mockSavedConfig = {
	id: "new-db",
	name: "Local",
	host: "127.0.0.1",
	port: "8123",
	username: "default",
	password: "",
	database: "openlit",
	projectId: null,
	environment: "production",
};
const mockRecorded = new Set<string>();
const mockMigrations = jest.fn();
const mockClient = {
	query: jest.fn(async () => ({ json: async () => [], close: jest.fn() })),
	command: jest.fn(async () => ({ query_id: "command" })),
	insert: jest.fn(async () => ({ query_id: "insert" })),
	exec: jest.fn(async () => ({ stream: { resume: jest.fn() } })),
};
const mockPool = { acquire: jest.fn(async () => mockClient), release: jest.fn() };
const mockOpenPlaitRead = jest.fn(async (..._args: unknown[]) => []);

jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		databaseConfig: {
			findFirst: jest.fn(async () => null),
			create: jest.fn(async () => mockSavedConfig),
			findUnique: jest.fn(async () => mockSavedConfig),
		},
		databaseConfigUser: {
			findFirst: jest.fn(async (args: any) =>
				args?.select?.databaseConfig ? { databaseConfig: mockSavedConfig } : null
			),
			create: jest.fn(async () => ({})),
		},
		clickhouseMigrations: {
			findFirst: jest.fn(async ({ where }: any) =>
				mockRecorded.has(where.AND.clickhouseMigrationId) ? { id: "record" } : null
			),
			create: jest.fn(async ({ data }: any) => {
				mockRecorded.add(data.clickhouseMigrationId);
				return { id: "record" };
			}),
		},
	},
}));
jest.mock("@/lib/session", () => ({
	getCurrentUser: jest.fn(async () => ({ id: "u1" })),
}));
jest.mock("@/lib/organisation", () => ({
	getCurrentOrganisation: jest.fn(async () => null),
	getCurrentProjectForOrganisation: jest.fn(async () => null),
}));
jest.mock("@/lib/platform/connectors/instances", () => ({
	syncDatabaseConfigConnector: jest.fn(async () => undefined),
	removeLegacyConnector: jest.fn(async () => undefined),
}));
jest.mock("@/lib/platform/clickhouse/clickhouse-client", () => ({
	__esModule: true,
	default: () => mockPool,
}));
jest.mock("@/lib/platform/openplait", () => ({
	executeOpenPlaitRead: (...args: unknown[]) => mockOpenPlaitRead(...args),
}));
jest.mock("@/clickhouse/migrations", () => ({
	__esModule: true,
	default: (...args: unknown[]) => mockMigrations(...args),
}));

import { upsertDBConfig } from "@/lib/db-config";
import { dataCollector } from "@/lib/platform/common";
import {
	clickhouseStoreKey,
	migrationQueues,
	migrationState,
} from "@/lib/platform/clickhouse/migration-state";
import CreateEvaluationTypeDefaultsMigration from "@/clickhouse/migrations/create-evaluation-type-defaults-migration";

const newConfig = {
	name: mockSavedConfig.name,
	host: mockSavedConfig.host,
	port: mockSavedConfig.port,
	username: mockSavedConfig.username,
	password: mockSavedConfig.password,
	database: mockSavedConfig.database,
};
const storeKey = clickhouseStoreKey(mockSavedConfig as any);

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	jest.clearAllMocks();
	mockRecorded.clear();
	migrationQueues.clear();
	migrationState.ready.clear();
	mockMigrations.mockReset().mockImplementation(async (id: string) => {
		const result = await CreateEvaluationTypeDefaultsMigration(id);
		if (!result.queriesRun) throw new Error("seed did not run");
	});
});

describe("database config creation migrations", () => {
	it("seeds once and marks the store ready before saving returns", async () => {
		await expect(upsertDBConfig({ ...newConfig })).resolves.toBe(
			"Added db details successfully"
		);

		expect(mockMigrations).toHaveBeenCalledTimes(1);
		expect(mockMigrations).toHaveBeenCalledWith("new-db");
		expect(mockClient.exec).toHaveBeenCalledTimes(1);
		expect(mockClient.insert).toHaveBeenCalledTimes(1);
		expect(migrationState.ready.has(storeKey)).toBe(true);
		expect(migrationQueues.has(storeKey)).toBe(false);

		// Later requests use the ready store without migrating again.
		await dataCollector({ query: "SELECT 1" }, "query", "new-db");
		expect(mockMigrations).toHaveBeenCalledTimes(1);
		expect(mockOpenPlaitRead).toHaveBeenCalledTimes(1);
	});

	it("holds normal requests for the new store until its migrations finish", async () => {
		const tableCreated = deferred();
		const release = deferred();
		mockClient.exec.mockImplementationOnce(async () => {
			tableCreated.resolve();
			await release.promise;
			return { stream: { resume: jest.fn() } };
		});

		const saving = upsertDBConfig({ ...newConfig });
		await tableCreated.promise;
		const request = dataCollector({ query: "SELECT 1" }, "query", "new-db");
		await flush();
		expect(mockOpenPlaitRead).not.toHaveBeenCalled();

		release.resolve();
		await saving;
		await expect(request).resolves.toMatchObject({ data: [] });
		expect(mockOpenPlaitRead).toHaveBeenCalledTimes(1);
		expect(mockMigrations).toHaveBeenCalledTimes(1);
		expect(mockClient.insert).toHaveBeenCalledTimes(1);
	});

	it("rejects the save and leaves the store unready when migrations fail", async () => {
		mockClient.insert.mockRejectedValueOnce(new Error("insert failed"));

		await expect(upsertDBConfig({ ...newConfig })).rejects.toThrow("seed did not run");
		expect(migrationState.ready.has(storeKey)).toBe(false);
		expect(migrationQueues.has(storeKey)).toBe(false);

		// The next request retries the migration before reading.
		await expect(
			dataCollector({ query: "SELECT 1" }, "query", "new-db")
		).resolves.toMatchObject({ data: [] });
		expect(mockMigrations).toHaveBeenCalledTimes(2);
		expect(mockClient.insert).toHaveBeenCalledTimes(2);
		expect(migrationState.ready.has(storeKey)).toBe(true);
	});
});
