import migrations from "@/clickhouse/migrations";
import { dataCollector } from "../common";
import asaw from "@/utils/asaw";
import { getAllDBConfigsInternal, getDBConfigByUser } from "@/lib/db-config";
import { consoleLog } from "@/utils/log";

/** The current user's active database config id, if they have one. */
async function getCurrentDBConfigId(): Promise<string | undefined> {
	const dbConfig = await getDBConfigByUser(true);
	return dbConfig && !Array.isArray(dbConfig) ? dbConfig.id : undefined;
}

/**
 * Pings the caller's active database config and, when it is reachable,
 * migrates that same config. The ping and the migrations must target the
 * same config: migrating a different one (e.g. the oldest in the instance)
 * fails the user-scoped config lookup for anyone outside that config's
 * project and surfaces as a connector error on every page.
 */
export async function pingClickhouse() {
	const [, dbConfigId] = await asaw(getCurrentDBConfigId());
	// No session or no current config: keep the plain ping, which reports
	// the same error it always has.
	if (!dbConfigId) return dataCollector({}, "ping");

	const pingResponse = await dataCollector({}, "ping", dbConfigId);
	if (pingResponse.data) {
		const [err] = await asaw(migrations(dbConfigId));
		return {
			err,
			data: !err,
		};
	}

	return pingResponse;
}

/**
 * Migrates the current user's active database config.
 */
export async function runClickhouseMigrations() {
	const dbConfigId = await getCurrentDBConfigId();
	if (!dbConfigId) {
		console.log("No current ClickHouse DB config found; skipping migrations");
		return;
	}

	await migrations(dbConfigId);
}

/**
 * Startup-only: migrates every database config in the instance, across all
 * organisations and projects. Runs without a user session, so each config is
 * resolved internally. One unreachable config must not block the others.
 */
export async function runClickhouseMigrationsForAllConfigs() {
	const dbConfigs = await getAllDBConfigsInternal();
	if (!dbConfigs.length) {
		console.log("No ClickHouse DB config found; skipping migrations");
		return { migrated: 0, failed: 0 };
	}

	let failed = 0;
	for (const dbConfig of dbConfigs) {
		const [err] = await asaw(migrations(dbConfig.id));
		if (err) {
			failed += 1;
			consoleLog(`ClickHouse migrations failed for database config ${dbConfig.id}:`, err);
		}
	}

	return { migrated: dbConfigs.length - failed, failed };
}
