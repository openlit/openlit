jest.mock("@/lib/db-config", () => ({
	getDBConfigByIdInternal: jest.fn(),
	getDBConfigByUser: jest.fn(),
}));
jest.mock("@/lib/platform/common", () => ({
	dataCollector: jest.fn(),
}));
jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		clickhouseMigrations: {
			findFirst: jest.fn(),
			create: jest.fn(),
			delete: jest.fn(),
		},
	},
}));
jest.mock("@/utils/log", () => ({
	consoleLog: jest.fn(),
}));

import getMessage from "@/constants/messages";
import { getDBConfigByIdInternal, getDBConfigByUser } from "@/lib/db-config";
import { dataCollector } from "@/lib/platform/common";
import prisma from "@/lib/prisma";
import SeedXinduProviderMigration from "@/clickhouse/migrations/seed-xindu-provider-migration";

describe("SeedXinduProviderMigration", () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it("returns DATABASE_CONFIG_NOT_FOUND when no database config exists", async () => {
		(getDBConfigByUser as jest.Mock).mockResolvedValue(null);
		const result = await SeedXinduProviderMigration();
		expect(result).toHaveProperty("err");
	});

	it("short-circuits when the migration has already run", async () => {
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-1" });
		(prisma.clickhouseMigrations.findFirst as jest.Mock).mockResolvedValue({
			id: "mig-1",
		});

		const result = await SeedXinduProviderMigration("db-1");
		expect(result).toEqual({ migrationExist: true });
		expect(dataCollector).not.toHaveBeenCalled();
	});

	it("seeds Xindu provider metadata, missing models, and records completion", async () => {
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-1" });
		(prisma.clickhouseMigrations.findFirst as jest.Mock).mockResolvedValue(null);
		(dataCollector as jest.Mock)
			// 1. existing providers query -> none
			.mockResolvedValueOnce({ data: [], err: null })
			// 2. insert provider metadata -> ok
			.mockResolvedValueOnce({ data: {}, err: null })
			// 3. existing models query -> one model already customized by user
			.mockResolvedValueOnce({
				data: [{ model_id: "deepseek-v3.2" }],
				err: null,
			})
			// 4. insert remaining models -> ok
			.mockResolvedValueOnce({ data: {}, err: null });
		(prisma.clickhouseMigrations.create as jest.Mock).mockResolvedValue({
			id: "mig-new",
		});

		const result = await SeedXinduProviderMigration("db-1");
		expect(result).toEqual({ data: "Xindu provider seed successful" });
		expect(dataCollector).toHaveBeenCalledTimes(4);

		const providerInsert = (dataCollector as jest.Mock).mock.calls[1][0];
		expect(providerInsert.values[0]).toMatchObject({
			provider_id: "xindu",
			display_name: "Xindu",
			requires_vault: true,
			is_default: true,
		});

		const modelsInsert = (dataCollector as jest.Mock).mock.calls[3][0];
		const insertedIds = modelsInsert.values.map((m: any) => m.model_id);
		expect(insertedIds).not.toContain("deepseek-v3.2");
		expect(insertedIds).toEqual([
			"gpt-5.4",
			"gpt-5.4-mini",
			"claude-sonnet-4-6",
			"claude-opus-4-6",
			"gemini-2.5-pro",
			"gemini-2.5-flash",
		]);
		expect(prisma.clickhouseMigrations.create).toHaveBeenCalledWith({
			data: {
				id: "seed-xindu-provider:db-1",
				databaseConfigId: "db-1",
				clickhouseMigrationId: "seed-xindu-provider",
			},
		});
	});

	it("skips inserts when provider and all models already exist", async () => {
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-1" });
		(prisma.clickhouseMigrations.findFirst as jest.Mock).mockResolvedValue(null);
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({
				data: [{ provider_id: "xindu" }],
				err: null,
			})
			.mockResolvedValueOnce({
				data: [
					{ model_id: "deepseek-v3.2" },
					{ model_id: "gpt-5.4" },
					{ model_id: "gpt-5.4-mini" },
					{ model_id: "claude-sonnet-4-6" },
					{ model_id: "claude-opus-4-6" },
					{ model_id: "gemini-2.5-pro" },
					{ model_id: "gemini-2.5-flash" },
				],
				err: null,
			});

		const result = await SeedXinduProviderMigration("db-1");
		expect(result).toEqual({ data: "Xindu provider seed successful" });
		expect(dataCollector).toHaveBeenCalledTimes(2);
	});

	it("returns OPERATION_FAILED when ClickHouse queries or inserts fail", async () => {
		const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-1" });
		(prisma.clickhouseMigrations.findFirst as jest.Mock).mockResolvedValue(null);

		(prisma.clickhouseMigrations.create as jest.Mock).mockResolvedValue({
			id: "seed-xindu-provider:db-1",
		});
		(prisma.clickhouseMigrations.delete as jest.Mock).mockResolvedValue({
			id: "seed-xindu-provider:db-1",
		});

		(dataCollector as jest.Mock).mockResolvedValueOnce({
			data: null,
			err: "query err",
		});
		expect(await SeedXinduProviderMigration("db-1")).toEqual({
			err: getMessage().OPERATION_FAILED,
		});

		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [], err: null })
			.mockResolvedValueOnce({ data: null, err: "insert provider err" });
		expect(await SeedXinduProviderMigration("db-1")).toEqual({
			err: getMessage().OPERATION_FAILED,
		});

		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ provider_id: "xindu" }], err: null })
			.mockResolvedValueOnce({ data: null, err: "model query err" });
		expect(await SeedXinduProviderMigration("db-1")).toEqual({
			err: getMessage().OPERATION_FAILED,
		});

		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ provider_id: "xindu" }], err: null })
			.mockResolvedValueOnce({ data: [], err: null })
			.mockResolvedValueOnce({ data: null, err: "model insert err" });
		expect(await SeedXinduProviderMigration("db-1")).toEqual({
			err: getMessage().OPERATION_FAILED,
		});

		expect(prisma.clickhouseMigrations.delete).toHaveBeenCalledTimes(4);
		expect(prisma.clickhouseMigrations.delete).toHaveBeenCalledWith({
			where: { id: "seed-xindu-provider:db-1" },
		});

		errorSpy.mockRestore();
	});

	it("prevents cross-instance duplicate ClickHouse inserts via deterministic primary-key lock", async () => {
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-multi-pod" });
		const lockRows = new Map<string, { id: string }>();
		const seededModels: Array<{ model_id: string }> = [];
		const seededProviders: Array<{ provider_id: string }> = [];

		// Simulate two independent app instances that both observe no existing row
		// before racing on prisma.clickhouseMigrations.create(@id).
		(prisma.clickhouseMigrations.findFirst as jest.Mock).mockResolvedValue(null);
		(prisma.clickhouseMigrations.create as jest.Mock).mockImplementation(
			async ({ data }: { data: { id: string } }) => {
				if (lockRows.has(data.id)) {
					const conflict = Object.assign(new Error("Unique constraint failed on the fields: (`id`)"), {
						code: "P2002",
					});
					throw conflict;
				}
				const row = { id: data.id };
				lockRows.set(data.id, row);
				return row;
			}
		);
		(dataCollector as jest.Mock).mockImplementation(async (payload: any, op: string) => {
			await new Promise((r) => setTimeout(r, 5));
			if (op === "query" && String(payload.query).includes("provider_metadata")) {
				return { data: [...seededProviders], err: null };
			}
			if (op === "query") {
				return { data: [...seededModels], err: null };
			}
			if (op === "insert" && Array.isArray(payload.values)) {
				if (payload.values[0]?.provider_id) {
					seededProviders.push(...payload.values);
				} else if (payload.values[0]?.model_id) {
					seededModels.push(...payload.values);
				}
			}
			return { data: "ok", err: null };
		});

		let instanceARunner!: typeof SeedXinduProviderMigration;
		let instanceBRunner!: typeof SeedXinduProviderMigration;
		jest.isolateModules(() => {
			instanceARunner = require("@/clickhouse/migrations/seed-xindu-provider-migration").default;
		});
		jest.isolateModules(() => {
			instanceBRunner = require("@/clickhouse/migrations/seed-xindu-provider-migration").default;
		});

		const [resA, resB] = await Promise.all([
			instanceARunner("db-multi-pod"),
			instanceBRunner("db-multi-pod"),
		]);

		expect([resA, resB]).toEqual(
			expect.arrayContaining([
				{ data: "Xindu provider seed successful" },
				{ migrationExist: true },
			])
		);
		expect(seededProviders).toHaveLength(1);
		expect(seededModels).toHaveLength(7);
	});

	it("serializes concurrent migration runs per database so Xindu rows are not duplicated", async () => {
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-concurrent" });
		let completedRecord: { id: string } | null = null;
		const seededModels: Array<{ model_id: string }> = [];
		const seededProviders: Array<{ provider_id: string }> = [];

		(prisma.clickhouseMigrations.findFirst as jest.Mock).mockImplementation(async () => completedRecord);
		(prisma.clickhouseMigrations.create as jest.Mock).mockImplementation(async () => {
			completedRecord = { id: "mig-done" };
			return completedRecord;
		});
		(dataCollector as jest.Mock).mockImplementation(async (payload: any, op: string) => {
			await new Promise((r) => setTimeout(r, 5));
			if (op === "query" && String(payload.query).includes("provider_metadata")) {
				return { data: [...seededProviders], err: null };
			}
			if (op === "query") {
				return { data: [...seededModels], err: null };
			}
			if (op === "insert" && Array.isArray(payload.values)) {
				if (payload.values[0]?.provider_id) {
					seededProviders.push(...payload.values);
				} else if (payload.values[0]?.model_id) {
					seededModels.push(...payload.values);
				}
			}
			return { data: "ok", err: null };
		});

		const [first, second] = await Promise.all([
			SeedXinduProviderMigration("db-concurrent"),
			SeedXinduProviderMigration("db-concurrent"),
		]);

		expect(first).toEqual({ data: "Xindu provider seed successful" });
		expect(second).toEqual({ migrationExist: true });
		expect(seededProviders).toHaveLength(1);
		expect(seededModels).toHaveLength(7);
	});
});
