const mockDataCollector = jest.fn();
const mockFindFirst = jest.fn();
const mockCreate = jest.fn();

jest.mock("@/lib/platform/common", () => ({
	dataCollector: (...args: unknown[]) => mockDataCollector(...args),
}));
jest.mock("@/lib/db-config", () => ({
	getDBConfigByIdInternal: jest.fn().mockImplementation(async ({ id }: { id: string }) => ({ id })),
	getDBConfigByUser: jest.fn().mockResolvedValue({ id: "db-current" }),
}));
jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		clickhouseMigrations: {
			findFirst: (...args: unknown[]) => mockFindFirst(...args),
			create: (...args: unknown[]) => mockCreate(...args),
		},
	},
}));
jest.mock("@/utils/log", () => ({ consoleLog: jest.fn() }));

import SeedBF16ProviderMigration from "@/clickhouse/migrations/seed-bf16-provider-migration";
import { DEFAULT_MODELS_BY_PROVIDER } from "@/lib/platform/providers/default-models";
import {
	OPENLIT_PROVIDER_METADATA_TABLE_NAME,
	OPENLIT_PROVIDER_MODELS_TABLE_NAME,
} from "@/lib/platform/providers/table-details";

describe("SeedBF16ProviderMigration", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockFindFirst.mockResolvedValue(null);
		mockCreate.mockResolvedValue({});
	});

	it("seeds BF16 models before provider metadata and records the migration", async () => {
		mockDataCollector.mockImplementation(async (_params, type) =>
			type === "query" ? { data: [] } : { data: true }
		);

		const result = await SeedBF16ProviderMigration("db-1");

		expect(result).toEqual({ data: "BF16 provider seed successful" });

		const insertCalls = mockDataCollector.mock.calls.filter(([, type]) => type === "insert");
		expect(insertCalls).toHaveLength(2);
		expect(insertCalls[0][0].table).toBe(OPENLIT_PROVIDER_MODELS_TABLE_NAME);
		expect(insertCalls[0][0].values.map((r: { model_id: string }) => r.model_id)).toEqual(
			DEFAULT_MODELS_BY_PROVIDER.bf16.map((m) => m.id)
		);
		expect(insertCalls[1][0].table).toBe(OPENLIT_PROVIDER_METADATA_TABLE_NAME);
		expect(insertCalls[1][0].values).toEqual([
			expect.objectContaining({
				provider_id: "bf16",
				display_name: "BF16",
				is_default: true,
			}),
		]);
		expect(mockCreate).toHaveBeenCalledWith({
			data: { databaseConfigId: "db-1", clickhouseMigrationId: "seed-bf16-provider" },
		});
	});

	it("serializes concurrent invocations for the same database config so models are inserted once", async () => {
		let releaseQuery!: () => void;
		const queryGate = new Promise<void>((resolve) => {
			releaseQuery = resolve;
		});

		mockDataCollector.mockImplementation(async (_params, type) => {
			if (type === "query") {
				await queryGate;
				return { data: [] };
			}
			return { data: true };
		});

		const first = SeedBF16ProviderMigration("db-concurrent");
		const second = SeedBF16ProviderMigration("db-concurrent");

		releaseQuery();
		const [res1, res2] = await Promise.all([first, second]);

		expect(res1).toEqual({ data: "BF16 provider seed successful" });
		expect(res2).toEqual({ data: "BF16 provider seed successful" });

		const modelInserts = mockDataCollector.mock.calls.filter(
			([params, type]) => type === "insert" && params.table === OPENLIT_PROVIDER_MODELS_TABLE_NAME
		);
		expect(modelInserts).toHaveLength(1);
		expect(mockCreate).toHaveBeenCalledTimes(1);
	});

	it("preserves existing user-edited rows and only seeds missing models", async () => {
		const existingId = "deepseek/deepseek-v4.1-flash-uncensored";
		mockDataCollector.mockImplementation(async (params, type) => {
			if (type === "query" && params.query.includes(OPENLIT_PROVIDER_MODELS_TABLE_NAME)) {
				return { data: [{ model_id: existingId }] };
			}
			if (type === "query" && params.query.includes(OPENLIT_PROVIDER_METADATA_TABLE_NAME)) {
				return { data: [{ provider_id: "bf16" }] };
			}
			return { data: true };
		});

		await SeedBF16ProviderMigration("db-existing");

		const modelInsert = mockDataCollector.mock.calls.find(
			([params, type]) => type === "insert" && params.table === OPENLIT_PROVIDER_MODELS_TABLE_NAME
		);
		const seededIds = (modelInsert?.[0].values as { model_id: string }[]).map((r) => r.model_id);
		expect(seededIds).not.toContain(existingId);
		expect(seededIds).toHaveLength(DEFAULT_MODELS_BY_PROVIDER.bf16.length - 1);

		const metadataInserts = mockDataCollector.mock.calls.filter(
			([params, type]) => type === "insert" && params.table === OPENLIT_PROVIDER_METADATA_TABLE_NAME
		);
		expect(metadataInserts).toHaveLength(0);
	});

	it("does not insert metadata and remains retryable when model seeding fails", async () => {
		const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
		let failModels = true;
		mockDataCollector.mockImplementation(async (params, type) => {
			if (type === "query") return { data: [] };
			if (type === "insert" && params.table === OPENLIT_PROVIDER_MODELS_TABLE_NAME && failModels) {
				return { err: "model insert failed" };
			}
			return { data: true };
		});

		const firstResult = await SeedBF16ProviderMigration("db-retry");
		expect(firstResult).toHaveProperty("err");
		expect(mockCreate).not.toHaveBeenCalled();
		expect(
			mockDataCollector.mock.calls.some(
				([params, type]) => type === "insert" && params.table === OPENLIT_PROVIDER_METADATA_TABLE_NAME
			)
		).toBe(false);

		failModels = false;
		const retryResult = await SeedBF16ProviderMigration("db-retry");
		expect(retryResult).toEqual({ data: "BF16 provider seed successful" });
		expect(mockCreate).toHaveBeenCalledTimes(1);
		errorSpy.mockRestore();
	});
});
