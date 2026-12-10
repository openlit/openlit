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

/** Configs migrated at the same time by the startup pass. */
export const STARTUP_MIGRATION_CONCURRENCY = 8;
/**
 * A config that does not answer a ping within this time is skipped. The
 * client's own request timeout is much longer, so without this one
 * unreachable host holds a worker for over a minute.
 */
export const STARTUP_PING_TIMEOUT_MS = 5000;

function pingWithTimeout(dbConfigId: string): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => resolve(false), STARTUP_PING_TIMEOUT_MS);
	});
	const ping = dataCollector({}, "ping", dbConfigId)
		.then(({ data }) => data === true)
		.catch(() => false);
	return Promise.race([ping, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Startup-only: migrates every database config in the instance, across all
 * organisations and projects. Runs without a user session, so each config is
 * resolved internally. Each config is pinged first, so an unreachable one is
 * skipped quickly with a single log line instead of failing every migration;
 * it is migrated later by `pingClickhouse` once it is reachable.
 */
export async function runClickhouseMigrationsForAllConfigs() {
	const dbConfigs = await getAllDBConfigsInternal();
	if (!dbConfigs.length) {
		console.log("No ClickHouse DB config found; skipping migrations");
		return { migrated: 0, failed: 0 };
	}

	let failed = 0;
	let next = 0;
	const worker = async () => {
		while (next < dbConfigs.length) {
			const dbConfig = dbConfigs[next++];
			if (!(await pingWithTimeout(dbConfig.id))) {
				failed += 1;
				consoleLog(`ClickHouse unreachable; skipped migrations for database config ${dbConfig.id}`);
				continue;
			}
			const [err] = await asaw(migrations(dbConfig.id));
			if (err) {
				failed += 1;
				consoleLog(`ClickHouse migrations failed for database config ${dbConfig.id}:`, String(err));
			}
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(STARTUP_MIGRATION_CONCURRENCY, dbConfigs.length) }, worker)
	);

	return { migrated: dbConfigs.length - failed, failed };
}
