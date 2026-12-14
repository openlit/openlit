import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseConfig } from "@prisma/client";

// Instrumentation and route bundles must share both readiness and the bypass
// context. A process-wide boolean would also let unrelated requests bypass it.
const globalForMigrations = global as unknown as {
	openlitClickhouseMigrationQueues?: Map<string, Promise<unknown>>;
	openlitClickhouseMigrationState?: {
		ready: Set<string>;
		context: AsyncLocalStorage<string>;
	};
};
export const migrationQueues = (globalForMigrations.openlitClickhouseMigrationQueues ??= new Map());
export const migrationState = (globalForMigrations.openlitClickhouseMigrationState ??= {
	ready: new Set<string>(),
	context: new AsyncLocalStorage<string>(),
});

export function clickhouseStoreKey(config: Pick<DatabaseConfig, "host" | "port" | "database">): string {
	return `store:${config.host}:${config.port}/${config.database}`;
}

export async function ensureClickhouseReady(config: DatabaseConfig): Promise<void> {
	const key = clickhouseStoreKey(config);
	if (migrationState.context.getStore() === key) return;

	// A connection check can append another pass while this request waits.
	while (migrationQueues.has(key)) {
		await migrationQueues.get(key);
	}
	if (!migrationState.ready.has(key)) {
		// Also covers requests arriving before startup has enumerated the
		// configs, configs still waiting for a worker, and failed startup passes.
		const { migrateClickhouseConfig } = await import("./helpers");
		await migrateClickhouseConfig(config.id);
	}
}
