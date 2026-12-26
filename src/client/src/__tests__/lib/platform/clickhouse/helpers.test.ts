const mockMigrations = jest.fn();
const mockDataCollector = jest.fn();
const mockGetDBConfigByUser = jest.fn();
const mockGetAllDBConfigsInternal = jest.fn();
const mockGetDBConfigByIdInternal = jest.fn();

jest.mock("@/clickhouse/migrations", () => ({
	__esModule: true,
	default: (...args: unknown[]) => mockMigrations(...args),
}));
jest.mock("@/lib/platform/common", () => ({
	dataCollector: (...args: unknown[]) => mockDataCollector(...args),
}));
jest.mock("@/lib/db-config", () => ({
	getDBConfigByUser: (...args: unknown[]) => mockGetDBConfigByUser(...args),
	getAllDBConfigsInternal: () => mockGetAllDBConfigsInternal(),
	getDBConfigByIdInternal: (...args: unknown[]) => mockGetDBConfigByIdInternal(...args),
}));
jest.mock("@/utils/log", () => ({ consoleLog: jest.fn() }));

import {
	pingClickhouse,
	runClickhouseMigrations,
	runClickhouseMigrationsForAllConfigs,
	STARTUP_MIGRATION_CONCURRENCY,
} from "@/lib/platform/clickhouse/helpers";

import { migrationState } from "@/lib/platform/clickhouse/migration-state";

describe("ClickHouse migration helpers", () => {
	beforeEach(() => {
		migrationState.ready.clear();
		jest.clearAllMocks();
		jest.spyOn(console, "log").mockImplementation();
		mockMigrations.mockResolvedValue(undefined);
		// Each config is its own ClickHouse store unless a test says otherwise.
		mockGetDBConfigByIdInternal.mockImplementation(async ({ id }: { id: string }) => ({
			id,
			host: `${id}.clickhouse`,
			port: "8123",
			database: "openlit",
		}));
	});

	/** Records how many migration passes run at once, per config id. */
	function trackOverlappingMigrations() {
		const active = new Set<string>();
		const overlaps: string[][] = [];
		mockMigrations.mockImplementation(async (id: string) => {
			if (active.size) overlaps.push([...Array.from(active), id]);
			active.add(id);
			await new Promise((resolve) => setTimeout(resolve, 1));
			active.delete(id);
		});
		return overlaps;
	}

	afterEach(() => {
		jest.restoreAllMocks();
	});

	describe("pingClickhouse", () => {
		it("pings and migrates the caller's current config, not the instance's oldest", async () => {
			// A user in a second organisation: their current config is not the
			// first one ever created.
			mockGetDBConfigByUser.mockResolvedValue({ id: "db-org2" });
			mockDataCollector.mockResolvedValue({ data: true });

			const result = await pingClickhouse();

			expect(mockGetDBConfigByUser).toHaveBeenCalledWith(true);
			expect(mockDataCollector).toHaveBeenCalledWith({}, "ping", "db-org2");
			expect(mockMigrations).toHaveBeenCalledTimes(1);
			expect(mockMigrations).toHaveBeenCalledWith("db-org2");
			expect(mockGetAllDBConfigsInternal).not.toHaveBeenCalled();
			expect(result).toEqual({ err: null, data: true });
		});

		it("reports a migration failure for the current config", async () => {
			mockGetDBConfigByUser.mockResolvedValue({ id: "db-org2" });
			mockDataCollector.mockResolvedValue({ data: true });
			mockMigrations.mockRejectedValue(new Error("migration failed"));

			await expect(pingClickhouse()).resolves.toEqual({ err: "Error: migration failed", data: false });
		});

		it("does not migrate when the ping fails", async () => {
			mockGetDBConfigByUser.mockResolvedValue({ id: "db-org2" });
			mockDataCollector.mockResolvedValue({ err: "unreachable" });

			await expect(pingClickhouse()).resolves.toEqual({ err: "unreachable" });
			expect(mockMigrations).not.toHaveBeenCalled();
		});

		it("falls back to the plain ping when there is no session or current config", async () => {
			mockGetDBConfigByUser.mockRejectedValue(new Error("Unauthorized"));
			mockDataCollector.mockResolvedValue({ err: "no config" });

			await expect(pingClickhouse()).resolves.toEqual({ err: "no config" });
			expect(mockDataCollector).toHaveBeenCalledWith({}, "ping");
			expect(mockMigrations).not.toHaveBeenCalled();
		});
	});

	describe("runClickhouseMigrations", () => {
		it("migrates only the caller's current config", async () => {
			mockGetDBConfigByUser.mockResolvedValue({ id: "db-org2" });

			await runClickhouseMigrations();

			expect(mockMigrations).toHaveBeenCalledTimes(1);
			expect(mockMigrations).toHaveBeenCalledWith("db-org2");
		});

		it("skips when the caller has no current config", async () => {
			mockGetDBConfigByUser.mockResolvedValue(undefined);

			await runClickhouseMigrations();

			expect(mockMigrations).not.toHaveBeenCalled();
		});
	});

	describe("runClickhouseMigrationsForAllConfigs", () => {
		beforeEach(() => {
			mockDataCollector.mockResolvedValue({ data: true });
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		it("migrates every config and keeps going past a failing one", async () => {
			mockGetAllDBConfigsInternal.mockResolvedValue([
				{ id: "db-org1" },
				{ id: "db-org2" },
				{ id: "db-org3" },
			]);
			mockMigrations.mockImplementation(async (id: string) => {
				if (id === "db-org1") throw new Error("unreachable");
			});

			const result = await runClickhouseMigrationsForAllConfigs();

			expect(mockMigrations.mock.calls.map(([id]) => id)).toEqual([
				"db-org1",
				"db-org2",
				"db-org3",
			]);
			expect(result).toEqual({ migrated: 2, failed: 1 });
		});

		it("skips migrations for a config that does not answer the ping", async () => {
			mockGetAllDBConfigsInternal.mockResolvedValue([{ id: "db-down" }, { id: "db-up" }]);
			mockDataCollector.mockImplementation(async (_params: unknown, _type: string, id: string) =>
				id === "db-down" ? { err: "ECONNREFUSED", data: false } : { data: true }
			);

			const result = await runClickhouseMigrationsForAllConfigs();

			expect(mockMigrations.mock.calls.map(([id]) => id)).toEqual(["db-up"]);
			expect(result).toEqual({ migrated: 1, failed: 1 });
		});

		it("gives up on a ping that hangs after five seconds instead of waiting for the client timeout", async () => {
			jest.useFakeTimers();
			mockGetAllDBConfigsInternal.mockResolvedValue([{ id: "db-hang" }]);
			let signal: AbortSignal | undefined;
			mockDataCollector.mockImplementation((params: { abort_signal?: AbortSignal }) => {
				signal = params.abort_signal;
				return new Promise(() => {});
			});

			let settled = false;
			const run = runClickhouseMigrationsForAllConfigs().finally(() => {
				settled = true;
			});
			await jest.advanceTimersByTimeAsync(4999);
			expect(settled).toBe(false);
			expect(signal?.aborted).toBe(false);

			await jest.advanceTimersByTimeAsync(1);
			await expect(run).resolves.toEqual({ migrated: 0, failed: 1 });
			// The hung request is cancelled, not left holding a connection.
			expect(signal?.aborted).toBe(true);
			expect(mockMigrations).not.toHaveBeenCalled();
		});

		it("does not migrate two configs on the same ClickHouse store at once", async () => {
			mockGetAllDBConfigsInternal.mockResolvedValue([{ id: "db-a" }, { id: "db-b" }]);
			mockGetDBConfigByIdInternal.mockImplementation(async ({ id }: { id: string }) => ({
				id,
				host: "shared.clickhouse",
				port: "8123",
				database: "openlit",
			}));
			const overlaps = trackOverlappingMigrations();

			const result = await runClickhouseMigrationsForAllConfigs();

			expect(mockMigrations).toHaveBeenCalledTimes(2);
			expect(overlaps).toEqual([]);
			expect(result).toEqual({ migrated: 2, failed: 0 });
		});

		it("shares the queue between separately bundled copies of the module", async () => {
			// Next.js loads this module once for instrumentation and once for
			// route handlers; both copies must use the same queue.
			let startupCopy!: typeof import("@/lib/platform/clickhouse/helpers");
			let routeCopy!: typeof import("@/lib/platform/clickhouse/helpers");
			jest.isolateModules(() => {
				startupCopy = require("@/lib/platform/clickhouse/helpers");
			});
			jest.isolateModules(() => {
				routeCopy = require("@/lib/platform/clickhouse/helpers");
			});
			expect(startupCopy).not.toBe(routeCopy);
			const overlaps = trackOverlappingMigrations();

			await Promise.all([
				startupCopy.migrateClickhouseConfig("db-org2"),
				routeCopy.migrateClickhouseConfig("db-org2"),
			]);

			expect(mockMigrations).toHaveBeenCalledTimes(2);
			expect(overlaps).toEqual([]);
		});

		it("makes a connection check wait for the startup pass on the same config", async () => {
			mockGetAllDBConfigsInternal.mockResolvedValue([{ id: "db-org2" }]);
			mockGetDBConfigByUser.mockResolvedValue({ id: "db-org2" });
			const overlaps = trackOverlappingMigrations();

			const startup = runClickhouseMigrationsForAllConfigs();
			const ping = pingClickhouse();

			await expect(Promise.all([startup, ping])).resolves.toEqual([
				{ migrated: 1, failed: 0 },
				{ err: null, data: true },
			]);
			expect(mockMigrations).toHaveBeenCalledTimes(2);
			expect(overlaps).toEqual([]);
		});

		it("migrates several configs at once, up to the concurrency limit", async () => {
			const configs = Array.from({ length: STARTUP_MIGRATION_CONCURRENCY * 2 }, (_, i) => ({ id: `db-${i}` }));
			mockGetAllDBConfigsInternal.mockResolvedValue(configs);
			let running = 0;
			let maxRunning = 0;
			mockMigrations.mockImplementation(async () => {
				running += 1;
				maxRunning = Math.max(maxRunning, running);
				await new Promise((resolve) => setTimeout(resolve, 1));
				running -= 1;
			});

			const result = await runClickhouseMigrationsForAllConfigs();

			expect(mockMigrations).toHaveBeenCalledTimes(configs.length);
			expect(maxRunning).toBe(STARTUP_MIGRATION_CONCURRENCY);
			expect(result).toEqual({ migrated: configs.length, failed: 0 });
		});

		it("does nothing when no configs exist", async () => {
			mockGetAllDBConfigsInternal.mockResolvedValue([]);

			await expect(runClickhouseMigrationsForAllConfigs()).resolves.toEqual({
				migrated: 0,
				failed: 0,
			});
			expect(mockMigrations).not.toHaveBeenCalled();
		});
	});
});
