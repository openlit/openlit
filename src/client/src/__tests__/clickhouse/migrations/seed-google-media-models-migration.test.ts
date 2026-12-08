const mockDataCollector = jest.fn();
const mockFindFirst = jest.fn();
const mockCreate = jest.fn();

jest.mock("@/lib/platform/common", () => ({
	dataCollector: (...args: unknown[]) => mockDataCollector(...args),
}));
jest.mock("@/lib/db-config", () => ({
	getDBConfigByIdInternal: jest.fn().mockResolvedValue({ id: "db-1" }),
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

import SeedGoogleMediaModelsMigration, {
	GOOGLE_MEDIA_MODEL_IDS,
} from "@/clickhouse/migrations/seed-google-media-models-migration";
import { DEFAULT_MODELS_BY_PROVIDER } from "@/lib/platform/providers/default-models";
import { OPENLIT_PROVIDER_MODELS_TABLE_NAME } from "@/lib/platform/providers/table-details";

type SeedRow = {
	provider: string;
	model_id: string;
	model_type: string;
	input_price_per_m_token: number;
	output_price_per_m_token: number;
	is_default: boolean;
};

function insertedRows(): SeedRow[] {
	const insertCall = mockDataCollector.mock.calls.find(([, type]) => type === "insert");
	return insertCall ? (insertCall[0].values as SeedRow[]) : [];
}

describe("SeedGoogleMediaModelsMigration", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockFindFirst.mockResolvedValue(null);
		mockCreate.mockResolvedValue({});
	});

	it("keeps every seeded id in the Google default registry", () => {
		const googleIds = new Set((DEFAULT_MODELS_BY_PROVIDER.google || []).map((m) => m.id));
		for (const id of GOOGLE_MEDIA_MODEL_IDS) {
			expect(googleIds.has(id)).toBe(true);
		}
	});

	it("inserts every missing model with its type and price, then records the migration", async () => {
		mockDataCollector.mockImplementation(async (_params, type) =>
			type === "query" ? { data: [] } : { data: true }
		);

		const result = await SeedGoogleMediaModelsMigration("db-1");

		expect(result).toEqual({ data: "Google media models seed successful" });
		const [queryParams, , dbConfigId] = mockDataCollector.mock.calls[0];
		expect(dbConfigId).toBe("db-1");
		expect(queryParams.query).toContain("provider = 'google'");

		const rows = insertedRows();
		expect(rows.map((r) => r.model_id).sort()).toEqual([...GOOGLE_MEDIA_MODEL_IDS].sort());
		const byId = Object.fromEntries(rows.map((r) => [r.model_id, r]));
		expect(byId["gemini-2.5-flash-image"]).toMatchObject({
			provider: "google",
			model_type: "chat",
			input_price_per_m_token: 0.3,
			output_price_per_m_token: 30,
			is_default: true,
		});
		// Per 1K images / 1K seconds, so the pricing export's /1000 gives
		// USD per image and per second.
		expect(byId["imagen-4.0-generate-001"]).toMatchObject({
			model_type: "images",
			input_price_per_m_token: 40,
		});
		expect(byId["veo-3.1-fast-generate-001"]).toMatchObject({
			model_type: "videos",
			input_price_per_m_token: 100,
		});
		expect(mockDataCollector.mock.calls.find(([, type]) => type === "insert")?.[0].table).toBe(
			OPENLIT_PROVIDER_MODELS_TABLE_NAME
		);
		expect(mockCreate).toHaveBeenCalledWith({
			data: { databaseConfigId: "db-1", clickhouseMigrationId: "seed-google-media-models" },
		});
	});

	it("leaves existing rows, including user-edited ones, untouched", async () => {
		mockDataCollector.mockImplementation(async (_params, type) =>
			type === "query"
				? { data: [{ model_id: "gemini-2.5-flash-image" }, { model_id: "veo-3.0-generate-001" }] }
				: { data: true }
		);

		await SeedGoogleMediaModelsMigration("db-1");

		const seededIds = insertedRows().map((r) => r.model_id);
		expect(seededIds).not.toContain("gemini-2.5-flash-image");
		expect(seededIds).not.toContain("veo-3.0-generate-001");
		expect(seededIds).toHaveLength(GOOGLE_MEDIA_MODEL_IDS.length - 2);
	});

	it("skips the insert when every model already exists", async () => {
		mockDataCollector.mockResolvedValue({
			data: GOOGLE_MEDIA_MODEL_IDS.map((model_id) => ({ model_id })),
		});

		await SeedGoogleMediaModelsMigration("db-1");

		expect(mockDataCollector.mock.calls.some(([, type]) => type === "insert")).toBe(false);
		expect(mockCreate).toHaveBeenCalled();
	});

	it("does nothing once the migration has run", async () => {
		mockFindFirst.mockResolvedValue({ id: "m1" });

		await expect(SeedGoogleMediaModelsMigration("db-1")).resolves.toEqual({ migrationExist: true });
		expect(mockDataCollector).not.toHaveBeenCalled();
	});

	it("reports a failed insert and does not record the migration, so it retries", async () => {
		mockDataCollector.mockImplementation(async (_params, type) =>
			type === "query" ? { data: [] } : { err: "insert failed" }
		);

		const result = await SeedGoogleMediaModelsMigration("db-1");

		expect(result).toHaveProperty("err");
		expect(mockCreate).not.toHaveBeenCalled();
	});
});
