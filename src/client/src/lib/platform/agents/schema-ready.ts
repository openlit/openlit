/**
 * Make sure the agents summary table has the `agent_name` column before the
 * Agents code reads or writes it.
 *
 * Startup migrations only run against the first database config, and a
 * config bound to the intelligence signal later (or one whose migration
 * failed) can still have the old table. The ALTER is idempotent (IF NOT
 * EXISTS), so it is run once per config per process; a failure is not cached
 * and is retried on the next call.
 */
import { intelligenceDataCollector } from "@/lib/platform/common";
import { AGENTS_SUMMARY_TABLE } from "./table-details";
import { agentsLogger } from "./logger";

const ready = new Map<string, Promise<boolean>>();

export function ensureAgentNameColumn(dbConfigId?: string): Promise<boolean> {
	const cacheKey = dbConfigId || "default";
	const existing = ready.get(cacheKey);
	if (existing) return existing;
	const attempt = intelligenceDataCollector(
		{
			query: `ALTER TABLE ${AGENTS_SUMMARY_TABLE} ADD COLUMN IF NOT EXISTS agent_name String DEFAULT ''`,
		},
		"exec",
		dbConfigId
	)
		.then((res) => {
			if (res.err) {
				agentsLogger.error("agents_agent_name_column_failed", { err: res.err });
				ready.delete(cacheKey);
				return false;
			}
			return true;
		})
		.catch((err) => {
			agentsLogger.error("agents_agent_name_column_failed", { err });
			ready.delete(cacheKey);
			return false;
		});
	ready.set(cacheKey, attempt);
	return attempt;
}

/** True when a ClickHouse error says the `agent_name` column is missing. */
export function isMissingAgentNameColumn(err: unknown): boolean {
	const text = String((err as { message?: string })?.message ?? err ?? "");
	return /agent_name/.test(text) && /(UNKNOWN_IDENTIFIER|Missing columns|Unknown expression|NO_SUCH_COLUMN|No such column|There's no column)/i.test(text);
}

/**
 * Run a summary-table read or write; when it fails because `agent_name` is
 * missing, add the column and run it once more.
 */
export async function withAgentNameColumn<T extends { err?: unknown }>(
	run: () => Promise<T>,
	dbConfigId?: string
): Promise<T> {
	const res = await run();
	if (!res.err || !isMissingAgentNameColumn(res.err)) return res;
	if (!(await ensureAgentNameColumn(dbConfigId))) return res;
	return run();
}

/** Test-only: forget which configs were checked. */
export function resetAgentNameColumnCache() {
	ready.clear();
}
