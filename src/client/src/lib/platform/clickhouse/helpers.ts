import migrations from "@/clickhouse/migrations";
import { dataCollector } from "../common";
import asaw from "@/utils/asaw";
import {
	getAllDBConfigsInternal,
	getDBConfigByIdInternal,
	getDBConfigByUser,
} from "@/lib/db-config";
import { consoleLog } from "@/utils/log";

/**
 * Migration passes per ClickHouse store, so that two passes over the same
 * store never run at once: the background startup pass, connection checks,
 * and configs that point at the same host and database. Concurrent passes
 * can both see a migration or seed as missing and apply it twice.
 *
 * Kept on the global object: Next.js bundles `instrumentation.ts` and the
 * route handlers separately, so each gets its own copy of this module.
 */
const globalForMigrations = global as unknown as {
	openlitClickhouseMigrationQueues?: Map<string, Promise<unknown>>;
};
const migrationQueues = (globalForMigrations.openlitClickhouseMigrationQueues ??= new Map<
	string,
	Promise<unknown>
>());

async function clickhouseStoreKey(dbConfigId: string): Promise<string> {
	const [, dbConfig] = await asaw(getDBConfigByIdInternal({ id: dbConfigId }));
	if (!dbConfig) return `config:${dbConfigId}`;
	return `store:${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`;
}

/**
 * Runs the migrations for one config after any pass already running or
 * queued for the same ClickHouse store has finished.
 */
export async function migrateClickhouseConfig(dbConfigId: string): Promise<void> {
	const key = await clickhouseStoreKey(dbConfigId);
	const previous = migrationQueues.get(key) ?? Promise.resolve();
	const run = previous.catch(() => undefined).then(() => migrations(dbConfigId));
	migrationQueues.set(key, run);
	try {
		await run;
	} finally {
		if (migrationQueues.get(key) === run) migrationQueues.delete(key);
	}
}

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
		// Waits for a startup pass still migrating this store, so the
		// connection check only succeeds once the schema is up to date.
		const [err] = await asaw(migrateClickhouseConfig(dbConfigId));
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

	await migrateClickhouseConfig(dbConfigId);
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
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<boolean>((resolve) => {
		timer = setTimeout(() => {
			// Cancel the request too, so a hung host does not keep a pooled
			// connection busy until the client's own request timeout.
			controller.abort();
			resolve(false);
		}, STARTUP_PING_TIMEOUT_MS);
	});
	const ping = dataCollector({ abort_signal: controller.signal }, "ping", dbConfigId)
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
			const [err] = await asaw(migrateClickhouseConfig(dbConfig.id));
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
