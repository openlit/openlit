import { AGENTS_SUMMARY_TABLE } from "@/lib/platform/agents/table-details";
import migrationHelper from "./migration-helper";

const MIGRATION_ID = "add-agents-summary-agent-name";

/**
 * Adds `agent_name` to openlit_agents_summary so one service that runs
 * several named agents (`gen_ai.agent.name`) shows one row per agent.
 *
 * Existing rows default to '' (a service-level row), which is exactly what
 * they are, so no backfill is needed: the materializer writes the split rows
 * on its next tick and removes the superseded service-level row.
 *
 * Idempotent: IF NOT EXISTS guards the ADD.
 */
export default async function AddAgentsSummaryAgentNameMigration(
	databaseConfigId?: string
) {
	const queries = [
		`
		ALTER TABLE ${AGENTS_SUMMARY_TABLE}
		ADD COLUMN IF NOT EXISTS agent_name String DEFAULT ''
		`,
	];

	return migrationHelper({
		clickhouseMigrationId: MIGRATION_ID,
		databaseConfigId,
		queries,
	});
}
