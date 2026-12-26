const mockMigrations = jest.fn();
const mockConfigs = new Map<string, any>();
const mockClient = {
	query: jest.fn(async () => ({ json: async () => [], close: jest.fn() })),
	command: jest.fn(async () => ({ query_id: "query" })),
	insert: jest.fn(async () => ({ query_id: "insert" })),
	exec: jest.fn(async () => ({ stream: { resume: jest.fn() } })),
};
const mockPool = { acquire: jest.fn(async () => mockClient), release: jest.fn() };
const mockOpenPlaitRead = jest.fn(async (..._args: unknown[]) => []);

jest.mock("@/clickhouse/migrations", () => ({
	__esModule: true,
	default: (...args: unknown[]) => mockMigrations(...args),
}));
jest.mock("@/lib/db-config", () => ({
	getDBConfigByUser: async () => mockConfigs.get("a"),
	getDBConfigByIdInternal: async ({ id }: { id: string }) => mockConfigs.get(id),
	getDBConfigByIdForBackground: async ({ id }: { id: string }) => mockConfigs.get(id),
}));
jest.mock("@/lib/platform/clickhouse/clickhouse-client", () => ({
	__esModule: true,
	default: () => mockPool,
}));
jest.mock("@/lib/platform/openplait", () => ({
	executeOpenPlaitRead: (...args: unknown[]) => mockOpenPlaitRead(...args),
}));

import { dataCollector, connectorDataCollector, intelligenceDataCollector } from "@/lib/platform/common";
import { migrateClickhouseConfig } from "@/lib/platform/clickhouse/helpers";
import { migrationQueues, migrationState } from "@/lib/platform/clickhouse/migration-state";

function deferred() {
	let resolve!: () => void;
	let reject!: (err: Error) => void;
	const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	jest.clearAllMocks();
	mockMigrations.mockReset().mockResolvedValue(undefined);
	migrationQueues.clear();
	migrationState.ready.clear();
	mockConfigs.clear();
	mockConfigs.set("a", { id: "a", host: "a", port: "8123", database: "openlit" });
	mockConfigs.set("b", { id: "b", host: "b", port: "8123", database: "openlit" });
});

it.each([
	["product reads", () => dataCollector({ query: "SELECT * FROM t" })],
	["connector reads", () => connectorDataCollector({ query: "SELECT * FROM t" }, "query", "a")],
	["internal reads", () => intelligenceDataCollector({ query: "SELECT * FROM t" }, "query", "a")],
	["commands", () => dataCollector({ query: "ALTER TABLE t" }, "command", "a")],
	["inserts", () => dataCollector({ table: "t", values: [{}] }, "insert", "a")],
	["execs", () => dataCollector({ query: "SELECT * FROM t" }, "exec", "a")],
])("holds %s until the store's migration finishes", async (_name, request) => {
	const started = deferred();
	const migration = deferred();
	mockMigrations.mockImplementationOnce(() => { started.resolve(); return migration.promise; });
	const startup = migrateClickhouseConfig("a");
	await started.promise;
	const response = request();
	await flush();
	expect(mockPool.acquire).not.toHaveBeenCalled();
	expect(mockOpenPlaitRead).not.toHaveBeenCalled();
	migration.resolve();
	await startup;
	expect((await response).err).toBeFalsy();
	expect(mockPool.acquire.mock.calls.length + mockOpenPlaitRead.mock.calls.length).toBe(1);
	expect(mockMigrations).toHaveBeenCalledTimes(1);
});

it("migrates a store on its first request even before startup has enumerated configs", async () => {
	await dataCollector({ query: "SELECT * FROM t" }, "query", "a");
	await dataCollector({ query: "SELECT * FROM t" }, "query", "a");
	expect(mockMigrations).toHaveBeenCalledTimes(1);
	expect(mockMigrations).toHaveBeenCalledWith("a");
	expect(mockMigrations.mock.invocationCallOrder[0]).toBeLessThan(mockOpenPlaitRead.mock.invocationCallOrder[0]);
});

it("lets another store and schema-free pings proceed while a migration runs", async () => {
	const started = deferred();
	const migration = deferred();
	mockMigrations.mockImplementationOnce(() => { started.resolve(); return migration.promise; });
	const startup = migrateClickhouseConfig("a");
	await started.promise;
	await expect(dataCollector({}, "ping", "a")).resolves.toMatchObject({ data: true });
	await expect(dataCollector({ query: "SELECT * FROM t" }, "query", "b")).resolves.toMatchObject({ data: [] });
	migration.resolve();
	await startup;
});

it("blocks requests to another config pointing at the same store", async () => {
	mockConfigs.set("b", { ...mockConfigs.get("a"), id: "b" });
	const migration = deferred();
	const started = deferred();
	mockMigrations.mockImplementationOnce(() => { started.resolve(); return migration.promise; });
	const startup = migrateClickhouseConfig("a");
	await started.promise;
	const response = dataCollector({ query: "SELECT * FROM t" }, "query", "b");
	await flush();
	expect(mockOpenPlaitRead).not.toHaveBeenCalled();
	migration.resolve();
	await startup;
	await response;
	expect(mockMigrations).toHaveBeenCalledTimes(1);
});

it("returns migration errors without running the query, and retries on the next request", async () => {
	mockMigrations.mockRejectedValueOnce(new Error("schema unavailable"));
	const response = await dataCollector({ query: "SELECT * FROM t" }, "query", "a");
	expect(response.err).toContain("schema unavailable");
	expect(mockOpenPlaitRead).not.toHaveBeenCalled();
	expect(mockPool.acquire).not.toHaveBeenCalled();
	await expect(dataCollector({ query: "SELECT * FROM t" }, "query", "a")).resolves.toMatchObject({ data: [] });
	expect(mockMigrations).toHaveBeenCalledTimes(2);
});

it("allows migration queries across bundles without letting simultaneous requests bypass readiness", async () => {
	let startupCopy!: typeof import("@/lib/platform/clickhouse/helpers");
	jest.isolateModules(() => { startupCopy = require("@/lib/platform/clickhouse/helpers"); });
	const started = deferred();
	const migration = deferred();
	mockMigrations.mockImplementationOnce(async () => {
		// Uses the route bundle's collector inside the startup bundle's context.
		await intelligenceDataCollector({ query: "CREATE TABLE t" }, "command", "a");
		started.resolve();
		await migration.promise;
	});
	const startup = startupCopy.migrateClickhouseConfig("a");
	await started.promise;
	expect(mockClient.command).toHaveBeenCalledWith({ query: "CREATE TABLE t" });
	const response = dataCollector({ query: "SELECT * FROM t" }, "query", "a");
	await flush();
	expect(mockOpenPlaitRead).not.toHaveBeenCalled();
	migration.resolve();
	await startup;
	await response;
	expect(mockOpenPlaitRead).toHaveBeenCalledTimes(1);
});

it("keeps a store unready if a queued migration fails after an earlier pass succeeds", async () => {
	const started = deferred();
	const firstPass = deferred();
	mockMigrations
		.mockImplementationOnce(() => { started.resolve(); return firstPass.promise; })
		.mockRejectedValueOnce(new Error("queued migration failed"));
	const first = migrateClickhouseConfig("a");
	await started.promise;
	const second = migrateClickhouseConfig("a");
	// Attach a rejection handler before releasing the first pass.
	const secondResult = second.catch((err) => err);
	await flush();
	const response = dataCollector({ query: "SELECT * FROM t" }, "query", "a");
	firstPass.resolve();
	await first;
	expect((await secondResult).message).toBe("queued migration failed");
	expect((await response).err).toContain("queued migration failed");
	expect(mockOpenPlaitRead).not.toHaveBeenCalled();
	await dataCollector({ query: "SELECT * FROM t" }, "query", "a");
	expect(mockMigrations).toHaveBeenCalledTimes(3);
});
