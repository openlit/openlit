import { dataCollector, intelligenceDataCollector } from "@/lib/platform/common";
import getMessage from "@/constants/messages";
import prisma from "@/lib/prisma";
import asaw from "@/utils/asaw";
import { getDBConfigByIdInternal, getDBConfigByUser } from "@/lib/db-config";
import {
	OPENLIT_PROVIDERS_TABLE_NAME,
	OPENLIT_PROVIDER_MODELS_TABLE_NAME,
} from "@/lib/platform/providers/table-details";
import {
	OPENLIT_OPENGROUND_CONFIG_TABLE_NAME,
	OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME,
} from "@/lib/platform/openground/table-details";
import { DEFAULT_MODELS_BY_PROVIDER } from "@/lib/platform/providers/default-models";
import { consoleLog } from "@/utils/log";

const MIGRATION_ID = "create-providers-and-provider-models-tables";

/**
 * Names of the legacy openground tables that exist in this database. Installs
 * that never had them would otherwise make ClickHouse log an UNKNOWN_TABLE
 * error on startup. Returns null when the lookup fails (or rejects), so the
 * caller falls back to attempting both copies rather than silently dropping
 * an upgraded install's data.
 */
async function existingLegacyTables(databaseConfigId: string): Promise<Set<string> | null> {
	const [lookupErr, lookup] = await asaw(intelligenceDataCollector(
		{
			query: `
				SELECT name
				FROM system.tables
				WHERE database = currentDatabase()
					AND name IN ('${OPENLIT_OPENGROUND_CONFIG_TABLE_NAME}', '${OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME}')
			`,
		},
		"query",
		databaseConfigId
	));
	const data = lookup?.data;
	if (lookupErr || lookup?.err || !Array.isArray(data)) return null;
	return new Set(
		data
			.map((row) => String((row as { name?: unknown })?.name ?? ""))
			.filter(Boolean)
	);
}

function isUnknownTableError(err: unknown): boolean {
	const e = err as { type?: unknown; code?: unknown; message?: unknown } | null;
	if (e && typeof e === "object") {
		if (e.type === "UNKNOWN_TABLE" || String(e.code) === "60") return true;
	}
	return /UNKNOWN_TABLE/.test(String(e?.message ?? err ?? ""));
}

/**
 * Creates the new independent provider management tables:
 *  - openlit_providers — provider API key configs
 *  - openlit_provider_models — ALL models (seeded defaults + user-created)
 *
 * Each ClickHouse instance is its own scope, so no database_config_id column
 * is needed inside these tables — the dataCollector routes to the right
 * ClickHouse via the databaseConfigId argument.
 *
 * On first run, copies data from the legacy openground-scoped tables and seeds
 * default (built-in) models from the static registry so all models are editable.
 */
export default async function CreateProvidersMigration(databaseConfigId?: string) {
	const [, dbConfig] = await asaw(
		databaseConfigId
			? getDBConfigByIdInternal({ id: databaseConfigId })
			: getDBConfigByUser(true)
	);

	if (!dbConfig?.id) return { err: getMessage().DATABASE_CONFIG_NOT_FOUND };

	// Check if migration already ran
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

	// 1. Create openlit_providers (provider configs / API key associations)
	const providersTableQuery = `
		CREATE TABLE IF NOT EXISTS ${OPENLIT_PROVIDERS_TABLE_NAME} (
			id UUID DEFAULT generateUUIDv4(),
			user_id String,
			provider String,
			vault_id String,
			model_id Nullable(String),
			is_active Boolean DEFAULT true,
			created_at DateTime DEFAULT now(),
			updated_at DateTime DEFAULT now(),

			INDEX id_index (id) TYPE bloom_filter GRANULARITY 1,
			INDEX provider_index (provider) TYPE bloom_filter GRANULARITY 1,
			INDEX active_index (is_active) TYPE bloom_filter GRANULARITY 1
		) ENGINE = MergeTree()
		ORDER BY (user_id, provider);
	`;

	// 2. Create openlit_provider_models (ALL models — seeded defaults + user-created)
	const modelsTableQuery = `
		CREATE TABLE IF NOT EXISTS ${OPENLIT_PROVIDER_MODELS_TABLE_NAME} (
			id UUID DEFAULT generateUUIDv4(),
			provider String,
			model_id String,
			display_name String,
			model_type String DEFAULT 'chat',
			context_window UInt32 DEFAULT 4096,
			input_price_per_m_token Float64 DEFAULT 0,
			output_price_per_m_token Float64 DEFAULT 0,
			cache_read_price_per_m_token Float64 DEFAULT 0,
			cache_creation_price_per_m_token Float64 DEFAULT 0,
			capabilities Array(String) DEFAULT [],
			is_default Boolean DEFAULT false,

			created_by_user_id String DEFAULT '',
			created_at DateTime DEFAULT now(),
			updated_at DateTime DEFAULT now()
		) ENGINE = MergeTree()
		PRIMARY KEY (provider, model_id)
		ORDER BY (provider, model_id, created_at);
	`;

	const createResults = await Promise.all([
		dataCollector({ query: providersTableQuery }, "exec", dbConfig.id),
		dataCollector({ query: modelsTableQuery }, "exec", dbConfig.id),
	]);

	const createErrors = createResults.filter((res) => res.err);
	if (createErrors.length > 0) {
		console.error("Providers migration create errors:", createErrors);
		return { err: getMessage().OPERATION_FAILED };
	}

	// 3 + 4. Copy rows from the legacy openground tables that exist. Upgraded
	// installs have both; on a fresh install the openground migration still
	// creates the (empty) config table, but never the custom-models table.
	// The legacy tables are dropped right after this migration is recorded, so
	// a failed copy must fail the migration and be retried on the next start.
	// Rows already copied by an earlier attempt are skipped, which keeps the
	// retry (or a concurrent run) from duplicating them.
	const legacyTables = await existingLegacyTables(dbConfig.id);
	const legacyCopies = [
		{
			table: OPENLIT_OPENGROUND_CONFIG_TABLE_NAME,
			query: `
				INSERT INTO ${OPENLIT_PROVIDERS_TABLE_NAME}
					(id, user_id, provider, vault_id, model_id, is_active, created_at, updated_at)
				SELECT id, user_id, provider, vault_id, model_id, is_active, created_at, updated_at
				FROM ${OPENLIT_OPENGROUND_CONFIG_TABLE_NAME}
				WHERE id NOT IN (SELECT id FROM ${OPENLIT_PROVIDERS_TABLE_NAME})
			`,
		},
		{
			table: OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME,
			query: `
				INSERT INTO ${OPENLIT_PROVIDER_MODELS_TABLE_NAME}
					(id, provider, model_id, display_name, model_type, context_window,
					 input_price_per_m_token, output_price_per_m_token, capabilities,
					 is_default, created_by_user_id, created_at, updated_at)
				SELECT
					id, provider, model_id, display_name,
					COALESCE(model_type, 'chat') as model_type,
					context_window, input_price_per_m_token, output_price_per_m_token,
					capabilities,
					false as is_default,
					created_by_user_id, created_at, updated_at
				FROM ${OPENLIT_OPENGROUND_CUSTOM_MODELS_TABLE_NAME}
				WHERE id NOT IN (SELECT id FROM ${OPENLIT_PROVIDER_MODELS_TABLE_NAME})
			`,
		},
	];
	for (const { table, query } of legacyCopies) {
		if (legacyTables && !legacyTables.has(table)) continue;
		const [copyErr, copyResult] = await asaw(
			dataCollector({ query }, "exec", dbConfig.id)
		);
		const err = copyErr || copyResult?.err;
		if (!err) continue;
		// Without a table list, a missing legacy table is expected; skip it.
		if (!legacyTables && isUnknownTableError(err)) {
			consoleLog(`Legacy ${table} does not exist — skipping copy`);
			continue;
		}
		console.error(`Providers migration could not copy ${table}:`, err);
		return { err: getMessage().OPERATION_FAILED };
	}

	// 5. Seed default models from the static registry.
	//    Skip any (provider, model_id) that already exists (user may have copied one in step 4).
	const defaultModelValues: Record<string, unknown>[] = [];
	for (const [provider, models] of Object.entries(DEFAULT_MODELS_BY_PROVIDER)) {
		for (const model of models) {
			defaultModelValues.push({
				provider,
				model_id: model.id,
				display_name: model.displayName,
				model_type: model.modelType || "chat",
				context_window: model.contextWindow,
				input_price_per_m_token: model.inputPricePerMToken,
				output_price_per_m_token: model.outputPricePerMToken,
				cache_read_price_per_m_token: model.cacheReadPricePerMToken || 0,
				cache_creation_price_per_m_token:
					model.cacheCreationPricePerMToken || 0,
				capabilities: model.capabilities || [],
				is_default: true,
				created_by_user_id: "",
			});
		}
	}

	const existingQuery = `
		SELECT provider, model_id
		FROM ${OPENLIT_PROVIDER_MODELS_TABLE_NAME}
	`;
	const { data: existingRows } = await dataCollector(
		{ query: existingQuery },
		"query",
		dbConfig.id
	);

	const existingKeys = new Set(
		((existingRows as any[]) || []).map((r) => `${r.provider}::${r.model_id}`)
	);

	const toSeed = defaultModelValues.filter(
		(m) => !existingKeys.has(`${m.provider}::${m.model_id}`)
	);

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
			console.error("Error seeding default models:", seedErr);
			return { err: getMessage().OPERATION_FAILED };
		}
	}

	// Record migration success
	await prisma.clickhouseMigrations.create({
		data: {
			databaseConfigId: dbConfig.id,
			clickhouseMigrationId: MIGRATION_ID,
		},
	});

	return { data: "Providers migration successful" };
}
