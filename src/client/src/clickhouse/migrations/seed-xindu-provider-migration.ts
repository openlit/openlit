import getMessage from "@/constants/messages";
import { getDBConfigByIdInternal, getDBConfigByUser } from "@/lib/db-config";
import { dataCollector } from "@/lib/platform/common";
import {
	DEFAULT_MODELS_BY_PROVIDER,
	DEFAULT_PROVIDERS,
} from "@/lib/platform/providers/default-models";
import {
	OPENLIT_PROVIDER_METADATA_TABLE_NAME,
	OPENLIT_PROVIDER_MODELS_TABLE_NAME,
} from "@/lib/platform/providers/table-details";
import prisma from "@/lib/prisma";
import asaw from "@/utils/asaw";
import { consoleLog } from "@/utils/log";

const MIGRATION_ID = "seed-xindu-provider";
const PROVIDER_ID = "xindu";
const inflightByDatabase = new Map<string, Promise<Record<string, unknown>>>();

function getMigrationLockId(databaseId: string): string {
	return `${MIGRATION_ID}:${databaseId}`;
}

function isUniqueConstraintError(err: unknown): boolean {
	if (!err) return false;
	if (typeof err === "object") {
		const code = (err as { code?: unknown }).code;
		if (code === "P2002") return true;
	}
	const message =
		typeof err === "object" && "message" in err
			? String((err as { message?: unknown }).message ?? "")
			: String(err);
	return /unique constraint|duplicate key/i.test(message);
}

async function runSeedForDatabase(
	databaseId: string
): Promise<Record<string, unknown>> {
	const lockId = getMigrationLockId(databaseId);
	const [, migrationExist] = await asaw(
		prisma.clickhouseMigrations.findFirst({
			where: {
				OR: [
					{ id: lockId },
					{
						databaseConfigId: databaseId,
						clickhouseMigrationId: MIGRATION_ID,
					},
				],
			},
		})
	);

	if (migrationExist?.id) {
		return { migrationExist: true };
	}

	const provider = DEFAULT_PROVIDERS.find((p) => p.providerId === PROVIDER_ID);
	const models = DEFAULT_MODELS_BY_PROVIDER[PROVIDER_ID] || [];
	if (!provider) {
		return { err: getMessage().OPERATION_FAILED };
	}

	let lockErr: unknown = null;
	try {
		await prisma.clickhouseMigrations.create({
			data: {
				id: lockId,
				databaseConfigId: databaseId,
				clickhouseMigrationId: MIGRATION_ID,
			},
		});
	} catch (err) {
		lockErr = err;
	}
	if (lockErr) {
		if (isUniqueConstraintError(lockErr)) {
			return { migrationExist: true };
		}
		const [, concurrentRecord] = await asaw(
			prisma.clickhouseMigrations.findFirst({
				where: {
					OR: [
						{ id: lockId },
						{
							databaseConfigId: databaseId,
							clickhouseMigrationId: MIGRATION_ID,
						},
					],
				},
			})
		);
		if (concurrentRecord?.id) {
			return { migrationExist: true };
		}
		console.error("Error claiming Xindu migration lock:", lockErr);
		return { err: getMessage().OPERATION_FAILED };
	}

	const releaseLock = async () => {
		if (typeof prisma.clickhouseMigrations.delete === "function") {
			await asaw(
				prisma.clickhouseMigrations.delete({
					where: { id: lockId },
				})
			);
		}
	};

	try {
		const { data: existingProviders, err: providerQueryErr } = await dataCollector(
			{
				query: `
					SELECT provider_id
					FROM ${OPENLIT_PROVIDER_METADATA_TABLE_NAME}
					WHERE provider_id = '${PROVIDER_ID}'
				`,
			},
			"query",
			databaseId
		);
		if (providerQueryErr) {
			consoleLog(providerQueryErr);
			await releaseLock();
			return { err: getMessage().OPERATION_FAILED };
		}

		if (!((existingProviders as { provider_id: string }[]) || []).length) {
			const { err: insertProviderErr } = await dataCollector(
				{
					table: OPENLIT_PROVIDER_METADATA_TABLE_NAME,
					values: [
						{
							provider_id: provider.providerId,
							display_name: provider.displayName,
							description: provider.description,
							requires_vault: provider.requiresVault,
							config_schema: JSON.stringify(provider.configSchema),
							is_default: true,
						},
					],
				},
				"insert",
				databaseId
			);
			if (insertProviderErr) {
				console.error("Error seeding Xindu provider metadata:", insertProviderErr);
				await releaseLock();
				return { err: getMessage().OPERATION_FAILED };
			}
		}

		const { data: existingModels, err: modelQueryErr } = await dataCollector(
			{
				query: `
					SELECT model_id
					FROM ${OPENLIT_PROVIDER_MODELS_TABLE_NAME}
					WHERE provider = '${PROVIDER_ID}'
				`,
			},
			"query",
			databaseId
		);
		if (modelQueryErr) {
			consoleLog(modelQueryErr);
			await releaseLock();
			return { err: getMessage().OPERATION_FAILED };
		}

		const existingModelIds = new Set(
			((existingModels as { model_id: string }[]) || []).map((row) => row.model_id)
		);
		const toSeed = models
			.filter((model) => !existingModelIds.has(model.id))
			.map((model) => ({
				provider: PROVIDER_ID,
				model_id: model.id,
				display_name: model.displayName,
				model_type: "chat",
				context_window: model.contextWindow,
				input_price_per_m_token: model.inputPricePerMToken,
				output_price_per_m_token: model.outputPricePerMToken,
				cache_read_price_per_m_token: model.cacheReadPricePerMToken || 0,
				cache_creation_price_per_m_token: model.cacheCreationPricePerMToken || 0,
				capabilities: model.capabilities || [],
				is_default: true,
				created_by_user_id: "",
			}));

		if (toSeed.length > 0) {
			const { err: seedErr } = await dataCollector(
				{
					table: OPENLIT_PROVIDER_MODELS_TABLE_NAME,
					values: toSeed,
				},
				"insert",
				databaseId
			);
			if (seedErr) {
				console.error("Error seeding Xindu models:", seedErr);
				await releaseLock();
				return { err: getMessage().OPERATION_FAILED };
			}
		}

		return { data: "Xindu provider seed successful" };
	} catch (unexpectedErr) {
		console.error("Unexpected error seeding Xindu provider:", unexpectedErr);
		await releaseLock();
		return { err: getMessage().OPERATION_FAILED };
	}
}

/**
 * Existing ClickHouse instances already ran the one-shot provider-metadata
 * and provider-models seeds, so they never pick up providers added to the
 * static registries later. Insert Xindu (and only Xindu) when it is missing,
 * without overwriting user-edited rows, serialized per database config.
 */
export default async function SeedXinduProviderMigration(
	databaseConfigId?: string
) {
	const [, dbConfig] = await asaw(
		databaseConfigId
			? getDBConfigByIdInternal({ id: databaseConfigId })
			: getDBConfigByUser(true)
	);

	if (!dbConfig?.id) return { err: getMessage().DATABASE_CONFIG_NOT_FOUND };

	const dbId = dbConfig.id;
	const previous = inflightByDatabase.get(dbId) ?? Promise.resolve({});
	const current = previous
		.catch(() => ({}))
		.then(() => runSeedForDatabase(dbId));
	inflightByDatabase.set(dbId, current);
	try {
		return await current;
	} finally {
		if (inflightByDatabase.get(dbId) === current) {
			inflightByDatabase.delete(dbId);
		}
	}
}
