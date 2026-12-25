import getMessage from "@/constants/messages";
import { getDBConfigByIdInternal, getDBConfigByUser } from "@/lib/db-config";
import { dataCollector } from "@/lib/platform/common";
import { DEFAULT_MODELS_BY_PROVIDER } from "@/lib/platform/providers/default-models";
import { OPENLIT_PROVIDER_MODELS_TABLE_NAME } from "@/lib/platform/providers/table-details";
import prisma from "@/lib/prisma";
import asaw from "@/utils/asaw";
import Sanitizer from "@/utils/sanitizer";
import { consoleLog } from "@/utils/log";

const MIGRATION_ID = "seed-google-media-models";
const PROVIDER_ID = "google";

/**
 * Model ids added to the Google defaults after existing instances already
 * ran the one-shot provider-models seed. Manage Models, the pricing export
 * and auto-pricing read prices from openlit_provider_models, so the rows
 * must exist in ClickHouse, not only in the static registry.
 */
export const GOOGLE_MEDIA_MODEL_IDS = [
	"gemini-2.5-flash-image",
	"gemini-2.5-flash-image-preview",
	"imagen-4.0-generate-001",
	"imagen-4.0-ultra-generate-001",
	"imagen-4.0-fast-generate-001",
	"imagen-3.0-generate-002",
	"imagen-3.0-generate-001",
	"imagen-3.0-fast-generate-001",
	"veo-2.0-generate-001",
	"veo-3.0-generate-001",
	"veo-3.0-generate-preview",
	"veo-3.0-fast-generate-001",
	"veo-3.0-fast-generate-preview",
	"veo-3.1-generate-001",
	"veo-3.1-generate-preview",
	"veo-3.1-fast-generate-001",
	"veo-3.1-fast-generate-preview",
];

/**
 * Inserts the Google image and video models (and Gemini 2.5 Flash Image)
 * when they are missing. Rows that already exist, including ones a user
 * created or edited, are left untouched.
 */
export default async function SeedGoogleMediaModelsMigration(
	databaseConfigId?: string
) {
	const [, dbConfig] = await asaw(
		databaseConfigId
			? getDBConfigByIdInternal({ id: databaseConfigId })
			: getDBConfigByUser(true)
	);

	if (!dbConfig?.id) return { err: getMessage().DATABASE_CONFIG_NOT_FOUND };

	const [, migrationExist] = await asaw(
		prisma.clickhouseMigrations.findFirst({
			where: {
				AND: {
					databaseConfigId: dbConfig.id,
					clickhouseMigrationId: MIGRATION_ID,
				},
			},
		})
	);

	if (migrationExist?.id) {
		return { migrationExist: true };
	}

	const wanted = new Set(GOOGLE_MEDIA_MODEL_IDS);
	const models = (DEFAULT_MODELS_BY_PROVIDER[PROVIDER_ID] || []).filter((model) =>
		wanted.has(model.id)
	);
	if (models.length !== GOOGLE_MEDIA_MODEL_IDS.length) {
		consoleLog(`${MIGRATION_ID}: default model registry is missing Google media models`);
		return { err: getMessage().OPERATION_FAILED };
	}

	const idList = GOOGLE_MEDIA_MODEL_IDS.map(
		(id) => `'${Sanitizer.sanitizeValue(id)}'`
	).join(", ");
	const { data: existingModels, err: modelQueryErr } = await dataCollector(
		{
			query: `
				SELECT model_id
				FROM ${OPENLIT_PROVIDER_MODELS_TABLE_NAME}
				WHERE provider = '${PROVIDER_ID}' AND model_id IN (${idList})
			`,
		},
		"query",
		dbConfig.id
	);
	if (modelQueryErr) {
		consoleLog(modelQueryErr);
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
			model_type: model.modelType || "chat",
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
			dbConfig.id
		);
		if (seedErr) {
			consoleLog(`${MIGRATION_ID}: error seeding models`, seedErr);
			return { err: getMessage().OPERATION_FAILED };
		}
	}

	await prisma.clickhouseMigrations.create({
		data: {
			databaseConfigId: dbConfig.id,
			clickhouseMigrationId: MIGRATION_ID,
		},
	});

	return { data: "Google media models seed successful" };
}
