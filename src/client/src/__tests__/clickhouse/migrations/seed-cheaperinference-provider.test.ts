jest.mock("@/lib/db-config", () => ({
	getDBConfigByIdInternal: jest.fn(),
	getDBConfigByUser: jest.fn(),
}));
jest.mock("@/lib/platform/common", () => ({ dataCollector: jest.fn() }));
jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: { clickhouseMigrations: { findFirst: jest.fn(), create: jest.fn() } },
}));

import seed from "@/clickhouse/migrations/seed-cheaperinference-provider-migration";
import { getDBConfigByIdInternal } from "@/lib/db-config";
import { dataCollector } from "@/lib/platform/common";
import prisma from "@/lib/prisma";

const collect = dataCollector as jest.Mock;
const migrations = prisma.clickhouseMigrations;

describe("Cheaper Inference provider seed", () => {
	beforeEach(() => {
		jest.resetAllMocks();
		(getDBConfigByIdInternal as jest.Mock).mockResolvedValue({ id: "db-1" });
		(migrations.findFirst as jest.Mock).mockResolvedValue(null);
	});

	it("leaves configured providers and edited models intact", async () => {
		collect
			.mockResolvedValueOnce({ data: [{ provider_id: "cheaperinference" }] })
			.mockResolvedValueOnce({ data: [{ model_id: "gpt-5.4-mini" }] })
			.mockResolvedValueOnce({});

		await seed("db-1");

		expect(collect).toHaveBeenCalledTimes(3);
		expect(collect).toHaveBeenLastCalledWith(
			expect.objectContaining({
				table: "openlit_provider_models",
				values: [expect.objectContaining({ provider: "cheaperinference", model_id: "gpt-5.4" })],
			}),
			"insert",
			"db-1"
		);
		expect(migrations.create).toHaveBeenCalledWith({
			data: { databaseConfigId: "db-1", clickhouseMigrationId: "seed-cheaperinference-provider" },
		});
	});

	it("does not write again after a successful migration", async () => {
		(migrations.findFirst as jest.Mock).mockResolvedValue({ id: "done" });
		await expect(seed("db-1")).resolves.toEqual({ migrationExist: true });
		expect(collect).not.toHaveBeenCalled();
		expect(migrations.create).not.toHaveBeenCalled();
	});

	it("leaves a failed model insert retryable", async () => {
		collect
			.mockResolvedValueOnce({ data: [] })
			.mockResolvedValueOnce({})
			.mockResolvedValueOnce({ data: [] })
			.mockResolvedValueOnce({ err: "insert failed" });

		await expect(seed("db-1")).resolves.toMatchObject({ err: expect.any(String) });
		expect(collect).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				table: "openlit_provider_metadata",
				values: [expect.objectContaining({ provider_id: "cheaperinference", requires_vault: true })],
			}),
			"insert",
			"db-1"
		);
		expect(migrations.create).not.toHaveBeenCalled();
	});

	it("does not seed when the migration history cannot be read", async () => {
		(migrations.findFirst as jest.Mock).mockRejectedValue(new Error("unavailable"));
		await expect(seed("db-1")).resolves.toMatchObject({ err: expect.any(String) });
		expect(collect).not.toHaveBeenCalled();
	});
});
