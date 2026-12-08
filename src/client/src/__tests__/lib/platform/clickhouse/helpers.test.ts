const mockMigrations = jest.fn();
const mockDataCollector = jest.fn();
const mockGetDBConfigByUser = jest.fn();
const mockGetAllDBConfigsInternal = jest.fn();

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
}));
jest.mock("@/utils/log", () => ({ consoleLog: jest.fn() }));

import {
	pingClickhouse,
	runClickhouseMigrations,
	runClickhouseMigrationsForAllConfigs,
} from "@/lib/platform/clickhouse/helpers";

describe("ClickHouse migration helpers", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		jest.spyOn(console, "log").mockImplementation();
		mockMigrations.mockResolvedValue(undefined);
	});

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
