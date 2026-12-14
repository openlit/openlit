/**
 * Next.js Instrumentation Hook
 * Runs before the server starts accepting requests
 * Used to run ClickHouse migrations on startup
 */

export async function register() {
	if (process.env.NEXT_RUNTIME === "nodejs") {
		console.log("🚀 Starting server initialization...");

		try {
			// Run ClickHouse migrations in the background: with many or
			// unreachable database configs they can take minutes, and the
			// server must not wait for them before taking traffic. A config
			// that is not migrated here is migrated by its next connection check.
			// Database reads and writes wait for their store's migrations in
			// common.ts; unrelated configs and non-database routes can proceed.
			const { runClickhouseMigrationsForAllConfigs } = await import(
				"@/lib/platform/clickhouse/helpers"
			);

			console.log("📦 Running ClickHouse migrations in the background...");
			void runClickhouseMigrationsForAllConfigs()
				.then(({ migrated, failed }) => {
					if (failed) {
						console.error(
							`❌ ClickHouse migrations failed for ${failed} database config(s); they will retry on the next connection check`
						);
					}
					console.log(`✅ ClickHouse migrations completed for ${migrated} database config(s)`);
				})
				.catch((error) => {
					console.error("❌ Error running ClickHouse migrations on startup:", error);
				});
		} catch (error) {
			console.error("❌ Error running ClickHouse migrations on startup:", error);
			// Don't throw - allow server to start even if migrations fail
			// This prevents the server from crashing if ClickHouse is temporarily unavailable
		}

		const apiURL =
			process.env.API_URL || `http://localhost:${process.env.PORT || 3000}`;

		try {
			// Restore cron jobs for auto-evaluations (survives new image deployments)
			const { restoreEvaluationCronJobs } = await import(
				"@/lib/platform/evaluation/config"
			);
			console.log("🔄 Restoring evaluation cron jobs...");
			if (await restoreEvaluationCronJobs(apiURL)) {
				console.log("✅ Evaluation cron jobs restored");
			}
		} catch (error) {
			console.error("❌ Error restoring evaluation cron jobs:", error);
			// Don't throw - allow server to start even if cron restore fails
		}

		try {
			// Restore cron jobs for auto-pricing
			const { restorePricingCronJobs } = await import(
				"@/lib/platform/pricing/config"
			);
			console.log("🔄 Restoring pricing cron jobs...");
			if (await restorePricingCronJobs(apiURL)) {
				console.log("✅ Pricing cron jobs restored");
			}
		} catch (error) {
			console.error("❌ Error restoring pricing cron jobs:", error);
			// Don't throw - allow server to start even if cron restore fails
		}

		try {
			// Install the agents materializer cron (writes openlit_agents_summary +
			// openlit_agent_versions in the background so UI reads stay fast).
			const { restoreAgentsMaterializeCron } = await import(
				"@/lib/platform/agents/config"
			);
			console.log("🔄 Installing agents materialize cron...");
			if (await restoreAgentsMaterializeCron(apiURL)) {
				console.log("✅ Agents materialize cron installed");
			}
		} catch (error) {
			console.error("❌ Error installing agents materialize cron:", error);
		}

		try {
			// Install the daily anonymous telemetry-snapshot cron (aggregate
			// inventory + world-total ingestion counts). Honors TELEMETRY_ENABLED.
			const { restoreTelemetrySnapshotCron } = await import(
				"@/lib/platform/telemetry-snapshot/config"
			);
			console.log("🔄 Installing telemetry snapshot cron...");
			if (await restoreTelemetrySnapshotCron(apiURL)) {
				console.log("✅ Telemetry snapshot cron installed");
			}
		} catch (error) {
			console.error("❌ Error installing telemetry snapshot cron:", error);
		}

		try {
			// Boot sync for active enterprise licenses (at most every 6h).
			// Neutral path: CE no-op; EE resolves via `@/lib/*` → `ee/lib/*`.
			const { syncAllActiveLicensesIfDue } = await import(
				"@/lib/license-boot-sync"
			);
			console.log("🔑 Syncing active enterprise licenses if due...");
			const syncResult = await syncAllActiveLicensesIfDue();
			if (syncResult.ran) {
				console.log(
					`✅ License sync completed for ${syncResult.organisations} organisation(s)`
				);
			} else {
				console.log("⏭️ License sync skipped (not due or offline)");
			}
		} catch (error) {
			console.error("❌ Error syncing enterprise licenses on startup:", error);
		}

		console.log("✨ Server initialization complete");
	}
}
