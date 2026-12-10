/**
 * Agents materializer — discovers agents from raw otel_traces +
 * openlit_controller_services, derives snapshots, and writes them into
 * openlit_agents_summary + openlit_agent_versions.
 *
 * Designed to be invoked from a cron tick (see scripts/agents/materialize.js
 * and /api/agents/materialize). UI request paths never call this directly —
 * they read from the materialized tables.
 */

import { intelligenceDataCollector } from "@/lib/platform/common";
import {
	CONTROLLER_DESIRED_STATES_V2_TABLE,
	CONTROLLER_SERVICES_TABLE,
} from "@/lib/platform/controller/table-details";
import type { AgentSource, CodingAgentVendor } from "@/types/agents";
import {
	CLUSTER_ID_SQL,
	RESOURCE_AGENT_NAME_SQL,
	SPAN_AGENT_NAME_SQL,
	TRACE_AGENT_NAMES_SQL,
	canonicalAgentName,
	computeAgentKey,
	invalidateAgent,
	normalizeDeploymentEnvironment,
} from "./agent-key";
import { invalidatePrefix } from "./cache";
import { agentsLogger } from "./logger";
import { withAgentNameColumn } from "./schema-ready";
import {
	deriveSnapshot,
	getLatestVersionsBatch,
	upsertVersion,
} from "./snapshot";
import { AGENTS_SUMMARY_TABLE, AGENT_VERSIONS_TABLE } from "./table-details";
import { escapeClickHouseString } from "@/lib/clickhouse-escape";
import { mergeProviders } from "./provider-normalize";
import { isControllerProductEnabled } from "@/lib/platform/controller/product";

/** SQL: fold empty / local-dev env labels into `default` (matches normalizeDeploymentEnvironment). */
const DEPLOYMENT_ENV_SQL = `multiIf(
	ResourceAttributes['deployment.environment'] = '', 'default',
	lower(ResourceAttributes['deployment.environment']) = 'local', 'default',
	ResourceAttributes['deployment.environment'] = 'default_environment', 'default',
	ResourceAttributes['deployment.environment']
)`;

/**
 * Maximum agents the materializer touches in a single tick.
 *
 * The materializer used to walk every discovered agent on every tick. With
 * 1000+ agents that means 1000+ snapshot derivations + version upserts +
 * insert -- enough to keep the cron busy past its 60s tick interval and
 * cause overlap. We cap each tick at this number and use a round-robin
 * cursor so the work amortizes across multiple ticks.
 *
 * Tunable via env so operators can crank it up when they have spare
 * ClickHouse capacity. 100 is a conservative default that keeps the worst
 * case under ~10s on a healthy ClickHouse.
 */
const MAX_AGENTS_PER_TICK = Math.max(
	1,
	Number(process.env.AGENTS_MATERIALIZE_MAX_PER_TICK || 100)
);

/**
 * Per-dbConfig cursor for round-robin processing. Index points to the next
 * starting position in the sorted agent list. Kept in-process; resets on
 * Node restart, which is fine -- a restart just re-processes from the top
 * of the agent list.
 */
const _materializeCursor = new Map<string, number>();

const escape = escapeClickHouseString;

/**
 * Upper bound on agent names kept per service in one discovery pass. Keeps a
 * misbehaving app that stamps a unique name per request from exploding the
 * agents table. The names kept are the busiest ones (span count, then name),
 * so the set is stable between ticks.
 */
const MAX_AGENT_NAMES_PER_SERVICE = 50;

/**
 * A named agent that went quiet keeps being rewritten (so its rolling 24h
 * request count decays to zero) for this long after it was last seen.
 */
const QUIET_NAMED_AGENT_REFRESH_MS = 25 * 60 * 60 * 1000;

/** Identity of a service deployment (without agent name). */
function serviceIdentity(cluster: string, env: string, serviceName: string) {
	return JSON.stringify([cluster, env, serviceName]);
}

/**
 * Decide which agent rows a service produces.
 *
 * - No agent names: one service-level row, exactly as before.
 * - One agent name: still one service-level row, so single-agent services
 *   keep their agent_key, URL and version history.
 * - Two or more names: one row per agent name.
 * - A service that was already split keeps splitting even when only one of
 *   its agents was active in this window, so rows don't flip back and forth
 *   between the split and the service-level identity. When none of its
 *   agents were named in this window it produces no rows at all (`[]`): the
 *   saved named rows stay, and no combined service-level row comes back.
 *
 * Returns `[""]` for the service-level row.
 */
export function resolveAgentNames(
	agentNames: readonly string[] | null | undefined,
	alreadySplit: boolean
): string[] {
	const names = Array.from(
		new Set((agentNames || []).map(canonicalAgentName).filter(Boolean))
	).sort();
	if (alreadySplit) return names;
	if (names.length >= 2) return names;
	return [""];
}

/** A named agent row already saved in the summary table. */
interface StoredNamedAgent {
	agent_key: string;
	agent_name: string;
	workload_key: string;
	first_seen: string;
	last_seen: string;
}

/**
 * Split state read from the summary table: named rows by service identity,
 * plus the workloads (cluster + workload_key) those rows belong to.
 */
interface SplitState {
	byService: Map<string, StoredNamedAgent[]>;
	workloads: Set<string>;
}

interface DiscoveredAgent {
	agent_key: string;
	service_name: string;
	/** '' for service-level rows; the agent name for split rows. */
	agent_name: string;
	environment: string;
	cluster_id: string;
	workload_key: string;
	source: AgentSource;
	controller_service_id: string;
	controller_instance_id: string;
	sdk_version: string;
	sdk_language: string;
	first_seen: string;
	last_seen: string;
	instrumentation_status: string;
	// Provider candidates the controller detected by scanning the process
	// (SDK packages or provider connection events). Lets the agents
	// table render provider logos for controller-discovered workloads
	// before any GenAI trace has arrived. Empty for SDK-only rows.
	controller_llm_providers: string[];
	// Coding-agent specific rollups, populated by discoverCodingAgents()
	// only on rows where source === 'coding'. All zero/empty for other rows.
	coding_agent_vendor?: CodingAgentVendor;
	coding_session_count_24h?: number;
	coding_cost_usd_24h?: number;
	coding_active_users_24h?: number;
	// Per-vendor code-change 24h rollups. Same `greatest(rollup,
	// per-edit-sum)` pattern as queries.ts so the hub agrees with
	// the per-session Sessions list.
	coding_lines_added_24h?: number;
	coding_lines_removed_24h?: number;
	coding_lines_accepted_24h?: number;
	coding_lines_rejected_24h?: number;
	coding_edit_accept_24h?: number;
	coding_edit_reject_24h?: number;
	coding_commit_count_24h?: number;
	coding_pr_count_24h?: number;
}

const SDK_DISCOVERY_LOOKBACK_MINUTES = 30;

/** Resolve an external traces adapter for this dbConfig, or null when built-in. */
async function resolveExternalTracesAdapter(dbConfigId?: string) {
	if (!dbConfigId) return null;
	try {
		const { getTelemetryAdapterForDbConfig } = await import(
			"@/lib/telemetry-source"
		);
		const resolved = await getTelemetryAdapterForDbConfig(dbConfigId, "traces");
		if (resolved.isBuiltIn) return null;
		return resolved.adapter;
	} catch (err) {
		agentsLogger.error("materializer_external_adapter_resolve_failed", {
			err,
			dbConfigId,
		});
		// Fail closed. Returning null here used to make every downstream branch
		// interpret an unavailable Tempo binding as "built-in ClickHouse" and
		// silently discover agents from the wrong otel_traces table.
		throw err;
	}
}

async function discoverAgents(
	dbConfigId?: string,
	clusterFilter?: string
): Promise<DiscoveredAgent[]> {
	const clusterPredicate = clusterFilter
		? `AND cluster_id = '${escape(clusterFilter)}'`
		: "";

	const tracesDbConfigId = await resolveCodingClickHouseDbConfigId(dbConfigId);
	const { resolveTracesTableRef } = await import(
		"@/lib/platform/connectors/datasource/clickhouse/direct-read"
	);
	const tracesTable = await resolveTracesTableRef(tracesDbConfigId);

	// SDK-side: deduplicate per (service_name, environment, cluster_id) over a
	// recent window. cluster_id defaults to 'default' for SDK-only agents.
	// workload_key comes from ResourceAttributes['service.workload.key'] which
	// the controller injects via OTEL_RESOURCE_ATTRIBUTES on managed processes;
	// SDK-only services emit it empty.
	// Coding-agent CLI spans are deliberately kept out of SDK discovery.
	// Three independent barriers exist; the first one a future change
	// breaks, the others catch it. They are listed in order of how
	// structurally robust they are:
	//
	//   1. Distro marker (PRIMARY). The CLI stamps
	//      telemetry.distro.name = 'openlit-cli' on every span as a
	//      resource attribute (see cli/internal/otlp/exporter.go). This
	//      identifies the entire emitting distribution -- there is
	//      nothing per-event about it; if even one span has it, every
	//      span from that process has it. A service_name that ever
	//      sets this distro inside the window is excluded entirely
	//      from SDK discovery via the cli_services anti-join below.
	//   2. coding_agent.session.id per-span filter (LEGACY backstop).
	//      Kept so historical data emitted before the distro marker
	//      shipped doesn't suddenly start showing up here. Remove
	//      this once the retention window has rolled past the distro
	//      cutover.
	//   3. The ReplacingMergeTree dedup on agent_key -- anything that
	//      slipped past both filters above would still end up
	//      fighting with the coding row, and we'd see the agent flip
	//      layout on every materialize tick. The user-visible symptom
	//      is "the SDK Overview tabs render on my Cursor agent"; the
	//      original bug was that only barrier #2 existed and any race
	//      or regression in the per-span stamp leaked a phantom SDK
	//      row. The structural fix is #1.
	const sdkWhere = `Timestamp >= now() - INTERVAL ${SDK_DISCOVERY_LOOKBACK_MINUTES} MINUTE
				AND ServiceName != ''
				AND ResourceAttributes['telemetry.sdk.name'] = 'openlit'
				-- Exclude controller-managed OBI/eBPF spans: when LLM Observability is
				-- enabled, OBI briefly emits a few spans with telemetry.sdk.name='openlit'
				-- under the original compose service-name (before the controller recreates
				-- the container with OTEL_SERVICE_NAME set). Without this filter those
				-- spans get discovered as a phantom SDK row that the workload_key dedup
				-- cannot merge with the controller row (their workload_key is empty).
				AND ResourceAttributes['telemetry.distro.name'] != 'opentelemetry-ebpf-instrumentation'
				-- Barrier #1: positive distro-name exclusion.
				AND ResourceAttributes['telemetry.distro.name'] != 'openlit-cli'
				-- Barrier #2: legacy per-span fallback for data emitted before
				-- the distro marker shipped. Remove after the retention window
				-- has rolled past.
				AND ResourceAttributes['coding_agent.session.id'] = ''
				AND SpanAttributes['coding_agent.session.id'] = ''
				-- Barrier #1 reinforced: even if individual spans don't have
				-- the distro marker, the service_name as a whole must not be
				-- one that ever emitted a CLI span in this window.
				AND (ServiceName, ${DEPLOYMENT_ENV_SQL}, if(ResourceAttributes['k8s.cluster.name'] != '', ResourceAttributes['k8s.cluster.name'], 'default')) NOT IN (SELECT service_name, environment, cluster_id FROM cli_services)`;
	const sdkQuery = `
		WITH
			-- Any service_name that emitted a CLI span (any distro =
			-- 'openlit-cli') inside the lookback window. This is the
			-- positive identifier that *this process* is a coding-agent
			-- hook, not a regular openlit-go SDK service. We exclude
			-- the entire (service, env, cluster) tuple even if some
			-- spans within it happen to lack coding_agent.session.id
			-- (e.g. a CLI startup span emitted before the first hook
			-- event, or any future leak).
			cli_services AS (
				SELECT DISTINCT
					ServiceName AS service_name,
					${DEPLOYMENT_ENV_SQL} AS environment,
					if(ResourceAttributes['k8s.cluster.name'] != '', ResourceAttributes['k8s.cluster.name'], 'default') AS cluster_id
				FROM ${tracesTable}
				WHERE Timestamp >= now() - INTERVAL ${SDK_DISCOVERY_LOOKBACK_MINUTES} MINUTE
					AND (
						ResourceAttributes['telemetry.distro.name'] = 'openlit-cli'
						OR ResourceAttributes['coding_agent.session.id'] != ''
						OR SpanAttributes['coding_agent.session.id'] != ''
					)
			),
			sdk_seen AS (
			SELECT
				ServiceName AS service_name,
				${DEPLOYMENT_ENV_SQL} AS environment,
				if(ResourceAttributes['k8s.cluster.name'] != '', ResourceAttributes['k8s.cluster.name'], 'default') AS cluster_id,
				argMax(ResourceAttributes['service.workload.key'], Timestamp) AS workload_key,
				argMax(ResourceAttributes['telemetry.sdk.version'], Timestamp) AS sdk_version,
				argMax(ResourceAttributes['telemetry.sdk.language'], Timestamp) AS sdk_language,
				min(Timestamp) AS first_seen,
				max(Timestamp) AS last_seen
			FROM ${tracesTable}
			WHERE ${sdkWhere}
			GROUP BY service_name, environment, cluster_id
		),
		-- Agent names per trace (span-level names win over the process-wide
		-- resource name; see TRACE_AGENT_NAMES_SQL), so a name is only
		-- discovered when some trace actually belongs to it.
		named_traces AS (
			SELECT
				ServiceName AS service_name,
				${DEPLOYMENT_ENV_SQL} AS environment,
				${CLUSTER_ID_SQL} AS cluster_id,
				TraceId,
				${TRACE_AGENT_NAMES_SQL} AS names,
				count() AS trace_spans,
				min(Timestamp) AS trace_first_seen,
				max(Timestamp) AS trace_last_seen
			FROM ${tracesTable}
			WHERE ${sdkWhere}
				AND (${SPAN_AGENT_NAME_SQL} != '' OR ${RESOURCE_AGENT_NAME_SQL} != '')
			GROUP BY service_name, environment, cluster_id, TraceId
		),
		named_seen AS (
			SELECT
				service_name,
				environment,
				cluster_id,
				agent_name,
				sum(trace_spans) AS agent_spans,
				min(trace_first_seen) AS agent_first_seen,
				max(trace_last_seen) AS agent_last_seen
			FROM named_traces
			ARRAY JOIN names AS agent_name
			GROUP BY service_name, environment, cluster_id, agent_name
		),
		-- Busiest names first (ties by name) so the cap keeps a stable set.
		named_agg AS (
			SELECT
				service_name,
				environment,
				cluster_id,
				arraySlice(
					arraySort(
						x -> (-toInt64(x.2), x.1),
						groupArray((agent_name, agent_spans, agent_first_seen, agent_last_seen))
					),
					1,
					${MAX_AGENT_NAMES_PER_SERVICE}
				) AS ranked,
				count() AS agent_name_total
			FROM named_seen
			GROUP BY service_name, environment, cluster_id
		)
		SELECT
			s.service_name AS service_name,
			s.environment AS environment,
			s.cluster_id AS cluster_id,
			s.workload_key AS workload_key,
			s.sdk_version AS sdk_version,
			s.sdk_language AS sdk_language,
			arrayMap(x -> x.1, n.ranked) AS agent_names,
			arrayMap(x -> toString(x.3), n.ranked) AS agent_first_seen,
			arrayMap(x -> toString(x.4), n.ranked) AS agent_last_seen,
			n.agent_name_total AS agent_name_total,
			s.first_seen AS first_seen,
			s.last_seen AS last_seen
		FROM sdk_seen AS s
		LEFT JOIN named_agg AS n
			ON n.service_name = s.service_name
			AND n.environment = s.environment
			AND n.cluster_id = s.cluster_id
	`;

	let sdkRows: Array<{
		service_name: string;
		environment: string;
		cluster_id: string;
		workload_key: string;
		sdk_version: string;
		sdk_language: string;
		agent_names?: string[];
		agent_first_seen?: string[];
		agent_last_seen?: string[];
		agent_name_total?: number | string;
		first_seen: string;
		last_seen: string;
	}> = [];
	// Services already split into named agents on an earlier tick. `null`
	// when the lookup failed: split state is then unknown.
	let splitState: SplitState | null = { byService: new Map(), workloads: new Set() };

	const externalAdapter = await resolveExternalTracesAdapter(dbConfigId);
	if (externalAdapter) {
		const { discoverSdkRowsFromAdapter } = await import("./external-discovery");
		sdkRows = await discoverSdkRowsFromAdapter(
			externalAdapter,
			SDK_DISCOVERY_LOOKBACK_MINUTES
		);
	} else {
		const sdkRes = await intelligenceDataCollector(
			{ query: sdkQuery },
			"query",
			tracesDbConfigId
		);
		if (sdkRes.err) {
			agentsLogger.error("materializer_sdk_discovery_failed", {
				err: sdkRes.err,
			});
		}
		sdkRows = (sdkRes.data as typeof sdkRows) || [];
		// Always loaded, not only when this window saw names: a split
		// service whose agents were all quiet must not fold back into one
		// combined row.
		splitState = await fetchSplitState(dbConfigId);
		for (const row of sdkRows) {
			const total = Number(row.agent_name_total || 0);
			if (total > MAX_AGENT_NAMES_PER_SERVICE) {
				agentsLogger.warn("materializer_agent_name_cap_exceeded", {
					serviceName: row.service_name,
					environment: row.environment,
					clusterId: row.cluster_id,
					agentNameCount: total,
					cap: MAX_AGENT_NAMES_PER_SERVICE,
				});
			}
		}
	}

	// The materializer needs to keep stopped workloads in agents_summary
	// even after their last heartbeat aged out of the 24h window. We do
	// that by UNION-ing the active heartbeat rows with the
	// lifetime-latest row for any workload whose lifecycle desired
	// state is 'stopped'. Without this, a workload that has been
	// stopped for >24h would silently disappear from the UI -- the
	// agents-list query reads agents_summary, and agents_summary only
	// keeps rows the materializer rewrites.
	const ctrlQuery = `
		WITH active AS (
			SELECT
				argMax(s.id, s.last_seen) AS id,
				argMax(s.controller_instance_id, s.last_seen) AS controller_instance_id,
				argMax(s.cluster_id, s.last_seen) AS cluster_id,
				argMax(s.service_name, s.last_seen) AS service_name,
				argMax(s.workload_key, s.last_seen) AS workload_key,
				argMax(s.instrumentation_status, s.last_seen) AS instrumentation_status,
				argMax(s.language_runtime, s.last_seen) AS language_runtime,
				argMax(s.resource_attributes, s.last_seen) AS resource_attributes,
				argMax(s.llm_providers, s.last_seen) AS llm_providers,
				min(s.first_seen) AS first_seen,
				max(s.last_seen) AS last_seen
			FROM ${CONTROLLER_SERVICES_TABLE} s FINAL
			WHERE s.last_seen >= now() - INTERVAL 24 HOUR
				${clusterPredicate}
			GROUP BY concat(s.cluster_id, ':', s.service_name)
		),
		stopped_keys AS (
			SELECT workload_key, cluster_id
			FROM ${CONTROLLER_DESIRED_STATES_V2_TABLE} FINAL
			WHERE feature = 'lifecycle' AND desired_status = 'stopped'
				AND workload_key != ''
				${clusterPredicate}
		),
		stopped AS (
			-- Lifetime lookup (no time bound) so stopped agents stay
			-- materialized regardless of how long they have been down.
			-- We bound the size by stopped_keys (small) and exclude
			-- anything already covered by the active CTE to avoid
			-- double-materializing the same workload. The dedup key is
			-- the same (cluster_id, service_name) tuple the active CTE
			-- groups by -- service_name alone would collide across
			-- clusters (e.g. "checkout" running in cluster-prod while
			-- stopped in cluster-staging).
			SELECT
				argMax(s.id, s.last_seen) AS id,
				argMax(s.controller_instance_id, s.last_seen) AS controller_instance_id,
				argMax(s.cluster_id, s.last_seen) AS cluster_id,
				argMax(s.service_name, s.last_seen) AS service_name,
				argMax(s.workload_key, s.last_seen) AS workload_key,
				argMax(s.instrumentation_status, s.last_seen) AS instrumentation_status,
				argMax(s.language_runtime, s.last_seen) AS language_runtime,
				argMax(s.resource_attributes, s.last_seen) AS resource_attributes,
				argMax(s.llm_providers, s.last_seen) AS llm_providers,
				min(s.first_seen) AS first_seen,
				max(s.last_seen) AS last_seen
			FROM ${CONTROLLER_SERVICES_TABLE} s FINAL
			WHERE (s.workload_key, s.cluster_id) IN (SELECT workload_key, cluster_id FROM stopped_keys)
				AND s.workload_key != ''
				${clusterPredicate}
			GROUP BY concat(s.cluster_id, ':', s.service_name)
			HAVING (cluster_id, service_name) NOT IN (SELECT cluster_id, service_name FROM active)
		),
		latest AS (
			SELECT * FROM active
			UNION ALL
			SELECT * FROM stopped
		)
		SELECT
			latest.id AS id,
			latest.controller_instance_id AS controller_instance_id,
			latest.cluster_id AS cluster_id,
			latest.service_name AS service_name,
			latest.workload_key AS workload_key,
			latest.instrumentation_status AS instrumentation_status,
			latest.language_runtime AS language_runtime,
			latest.resource_attributes AS resource_attributes,
			latest.llm_providers AS llm_providers,
			latest.first_seen AS first_seen,
			latest.last_seen AS last_seen
		FROM latest
	`;
	let ctrlRows: Array<{
		id: string;
		controller_instance_id: string;
		cluster_id: string;
		service_name: string;
		workload_key: string;
		instrumentation_status: string;
		language_runtime: string;
		resource_attributes: Record<string, string> | string[][] | null;
		llm_providers: string[] | null;
		first_seen: string;
		last_seen: string;
	}> = [];
	if (isControllerProductEnabled()) {
		const ctrlRes = await intelligenceDataCollector({ query: ctrlQuery }, "query", dbConfigId);
		if (ctrlRes.err) {
			agentsLogger.error("materializer_controller_discovery_failed", {
				err: ctrlRes.err,
			});
		}
		ctrlRows =
			(ctrlRes.data as typeof ctrlRows) || [];
	}

	const merged = new Map<string, DiscoveredAgent>();
	// Secondary index: (cluster_id|workload_key) -> agent_key in `merged`.
	// Used when a controller row arrives and an SDK row already exists for the
	// same workload but under a different service.name (e.g. controller
	// catalogues a docker container as `demo-openai-app` while the bootstrapped
	// SDK still emits as `openai-app`). Matching by workload_key bridges them
	// into a single `source='both'` row keyed by the controller's agent_key.
	const sdkByWorkloadKey = new Map<string, string>();
	// Services split into named agents: service-level agent_key -> the
	// per-agent keys. A controller row for that service attaches to every
	// per-agent row instead of creating its own service-level row.
	const splitKeysByServiceKey = new Map<string, string[]>();
	const splitServiceKeyByWorkload = new Map<string, string>();

	const nowMs = Date.now();
	for (const row of sdkRows) {
		if (!row.service_name) continue;
		const env = normalizeDeploymentEnvironment(row.environment);
		const cluster = row.cluster_id || "default";
		const serviceKey = computeAgentKey(cluster, env, row.service_name);
		const workloadKey = row.workload_key || "";
		const identity = serviceIdentity(cluster, env, row.service_name);
		const seenNames = (row.agent_names || []).map(canonicalAgentName);
		// Per-agent activity window, so a named row never shows a sibling's
		// first/last activity.
		const activity = new Map<string, { first_seen: string; last_seen: string }>();
		seenNames.forEach((name, i) => {
			if (!name) return;
			activity.set(name, {
				first_seen: row.agent_first_seen?.[i] || row.first_seen,
				last_seen: row.agent_last_seen?.[i] || row.last_seen,
			});
		});
		const distinctSeen = new Set(seenNames.filter(Boolean));

		if (!splitState) {
			// Split state unknown. A service with two or more names splits
			// either way, and one with none stays service-level either way;
			// only a single-name service depends on history, so leave it
			// untouched this tick instead of guessing its identity.
			if (distinctSeen.size === 1) {
				agentsLogger.warn("materializer_split_state_unknown_skip", {
					serviceName: row.service_name,
				});
				continue;
			}
		}
		const stored = splitState?.byService.get(identity) || [];
		const agentNames = resolveAgentNames(seenNames, stored.length > 0);
		// Named agents that went quiet keep being refreshed for a day so
		// their rolling request count reaches zero instead of freezing.
		for (const prior of stored) {
			if (activity.has(prior.agent_name)) continue;
			const lastSeenMs = Date.parse(
				String(prior.last_seen).replace(" ", "T") + "Z"
			);
			if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs > QUIET_NAMED_AGENT_REFRESH_MS) {
				continue;
			}
			agentNames.push(prior.agent_name);
			activity.set(prior.agent_name, {
				first_seen: prior.first_seen,
				last_seen: prior.last_seen,
			});
		}
		for (const agentName of agentNames) {
			const key = agentName
				? computeAgentKey(cluster, env, row.service_name, agentName)
				: serviceKey;
			const window = agentName ? activity.get(agentName) : undefined;
			merged.set(key, {
				agent_key: key,
				service_name: row.service_name,
				agent_name: agentName,
				environment: env,
				cluster_id: cluster,
				workload_key: workloadKey,
				source: "sdk",
				controller_service_id: "",
				controller_instance_id: "",
				sdk_version: row.sdk_version || "",
				sdk_language: row.sdk_language || "",
				first_seen: window?.first_seen || row.first_seen,
				last_seen: window?.last_seen || row.last_seen,
				instrumentation_status: "instrumented",
				controller_llm_providers: [],
			});
			if (agentName) {
				const keys = splitKeysByServiceKey.get(serviceKey) || [];
				keys.push(key);
				splitKeysByServiceKey.set(serviceKey, keys);
			}
		}
		if (workloadKey && agentNames.length) {
			if (agentNames[0]) {
				splitServiceKeyByWorkload.set(`${cluster}|${workloadKey}`, serviceKey);
			} else {
				sdkByWorkloadKey.set(`${cluster}|${workloadKey}`, serviceKey);
			}
		}
	}

	// Service-level keys of every service already split into named agents,
	// whether or not those agents were active this tick.
	const storedSplitServiceKeys = new Set<string>();
	splitState?.byService.forEach((_rows, identity) => {
		const [cluster, env, serviceName] = JSON.parse(identity) as [string, string, string];
		storedSplitServiceKeys.add(computeAgentKey(cluster, env, serviceName));
	});

	// Saved named rows by their service-level key and by workload, so a
	// controller row can reach named agents that discovery did not cover
	// this tick (quiet for over a day, or a split service with no traffic).
	const storedNamedByServiceKey = new Map<string, StoredNamedAgent[]>();
	const storedServiceKeyByWorkload = new Map<string, string>();
	splitState?.byService.forEach((rows, identity) => {
		const [cluster, env, serviceName] = JSON.parse(identity) as [string, string, string];
		const serviceKey = computeAgentKey(cluster, env, serviceName);
		storedNamedByServiceKey.set(serviceKey, rows);
		for (const stored of rows) {
			if (stored.workload_key) {
				storedServiceKeyByWorkload.set(`${cluster}|${stored.workload_key}`, serviceKey);
			}
		}
	});
	const quietRefreshes: QuietNamedControllerRefresh[] = [];

	for (const row of ctrlRows) {
		if (!row.service_name) continue;
		const cluster = row.cluster_id || "default";
		const attrs = parseResourceAttributes(row.resource_attributes);
		const env = normalizeDeploymentEnvironment(
			attrs["deployment.environment"]
		);
		const workloadKey = row.workload_key || "";
		const ctrlKey = computeAgentKey(cluster, env, row.service_name);
		const ctrlProviders = Array.isArray(row.llm_providers)
			? row.llm_providers.filter(Boolean)
			: [];
		const attachController = (target: DiscoveredAgent) => {
			target.source = "both";
			target.workload_key = workloadKey || target.workload_key;
			target.controller_service_id = row.id;
			target.controller_instance_id = row.controller_instance_id;
			target.instrumentation_status =
				row.instrumentation_status || target.instrumentation_status;
			target.sdk_language = row.language_runtime || target.sdk_language;
			// A named agent keeps its own activity window; the controller
			// heartbeat describes the shared process, not this agent.
			if (!target.agent_name) {
				target.first_seen = earliest(target.first_seen, row.first_seen);
				target.last_seen = latest(target.last_seen, row.last_seen);
			}
			target.controller_llm_providers = ctrlProviders;
		};

		// The SDK split this workload into named agents: every agent row
		// shares the controller (same process), and no separate
		// service-level controller row is created.
		// Named agents saved for this workload that are not rewritten this
		// tick still get the controller's current fields, so their status
		// does not wait for the agent to send traffic again.
		const storedServiceKey = storedNamedByServiceKey.has(ctrlKey)
			? ctrlKey
			: workloadKey
				? storedServiceKeyByWorkload.get(`${cluster}|${workloadKey}`)
				: undefined;
		const quietKeys = (storedServiceKey ? storedNamedByServiceKey.get(storedServiceKey) || [] : [])
			.map((stored) => stored.agent_key)
			.filter((key) => key && !merged.has(key));
		if (quietKeys.length) {
			quietRefreshes.push({
				agentKeys: quietKeys,
				workloadKey,
				controllerServiceId: row.id,
				controllerInstanceId: row.controller_instance_id,
				instrumentationStatus: row.instrumentation_status || "",
				languageRuntime: row.language_runtime || "",
			});
		}

		const splitServiceKey = splitKeysByServiceKey.has(ctrlKey)
			? ctrlKey
			: workloadKey
				? splitServiceKeyByWorkload.get(`${cluster}|${workloadKey}`)
				: undefined;
		const splitKeys = splitServiceKey
			? splitKeysByServiceKey.get(splitServiceKey)
			: undefined;
		if (splitKeys?.length) {
			for (const key of splitKeys) {
				const target = merged.get(key);
				if (target) attachController(target);
			}
			continue;
		}
		// Split earlier but no named agent active this tick: the saved named
		// rows stand, and no combined service-level row is created for the
		// controller.
		if (
			storedSplitServiceKeys.has(ctrlKey) ||
			(workloadKey && splitState?.workloads.has(`${cluster}|${workloadKey}`))
		) {
			continue;
		}

		// Workload-key match takes precedence over service-name match so the
		// controller's name is canonical even when the SDK reported a different
		// service.name.
		let existing: DiscoveredAgent | undefined;
		const matchedSdkKey = workloadKey
			? sdkByWorkloadKey.get(`${cluster}|${workloadKey}`)
			: undefined;
		if (matchedSdkKey && matchedSdkKey !== ctrlKey) {
			const sdkRow = merged.get(matchedSdkKey);
			if (sdkRow) {
				merged.delete(matchedSdkKey);
				existing = {
					...sdkRow,
					agent_key: ctrlKey,
					service_name: row.service_name,
					environment: env,
				};
				merged.set(ctrlKey, existing);
			}
		} else {
			existing = merged.get(ctrlKey);
		}

		if (existing) {
			attachController(existing);
		} else {
			merged.set(ctrlKey, {
				agent_key: ctrlKey,
				service_name: row.service_name,
				agent_name: "",
				environment: env,
				cluster_id: cluster,
				workload_key: workloadKey,
				source: "controller",
				controller_service_id: row.id,
				controller_instance_id: row.controller_instance_id,
				sdk_version: attrs["telemetry.sdk.version"] || "",
				sdk_language: attrs["telemetry.sdk.language"] || row.language_runtime || "",
				first_seen: row.first_seen,
				last_seen: row.last_seen,
				instrumentation_status: row.instrumentation_status || "discovered",
				controller_llm_providers: ctrlProviders,
			});
		}
	}

	await refreshQuietNamedControllerFields(quietRefreshes, dbConfigId);

	return Array.from(merged.values());
}

/** Controller fields to copy onto saved named rows that are not rewritten. */
interface QuietNamedControllerRefresh {
	agentKeys: string[];
	workloadKey: string;
	controllerServiceId: string;
	controllerInstanceId: string;
	instrumentationStatus: string;
	languageRuntime: string;
}

const INSTRUMENTATION_STATUSES = new Set(["discovered", "instrumented"]);

/**
 * Copy the controller's current fields onto saved named-agent rows without
 * re-deriving them from traces: the row is re-inserted from its own FINAL
 * state with only the controller columns replaced, as `attachController`
 * would set them, and only when one of them changed. Named rows keep their
 * own activity window, so first/last seen are left alone.
 */
async function refreshQuietNamedControllerFields(
	refreshes: QuietNamedControllerRefresh[],
	dbConfigId?: string
): Promise<void> {
	for (const refresh of refreshes) {
		const keys = refresh.agentKeys.map((key) => `'${escape(key)}'`).join(", ");
		const workloadKey = escape(refresh.workloadKey);
		const serviceId = escape(refresh.controllerServiceId);
		const instanceId = escape(refresh.controllerInstanceId);
		const status = INSTRUMENTATION_STATUSES.has(refresh.instrumentationStatus)
			? `'${refresh.instrumentationStatus}'`
			: "instrumentation_status";
		const language = escape(refresh.languageRuntime);
		const workloadExpr = `if('${workloadKey}' != '', '${workloadKey}', workload_key)`;
		const res = await intelligenceDataCollector(
			{
				query: `
					INSERT INTO ${AGENTS_SUMMARY_TABLE}
					SELECT * REPLACE (
						'both' AS source,
						${workloadExpr} AS workload_key,
						'${serviceId}' AS controller_service_id,
						'${instanceId}' AS controller_instance_id,
						${status} AS instrumentation_status,
						if('${language}' != '', '${language}', sdk_language) AS sdk_language,
						now() AS updated_at
					)
					FROM ${AGENTS_SUMMARY_TABLE} FINAL
					WHERE agent_key IN (${keys})
						AND (
							source != 'both'
							OR workload_key != ${workloadExpr}
							OR controller_service_id != '${serviceId}'
							OR controller_instance_id != '${instanceId}'
							OR instrumentation_status != ${status}
						)
				`,
			},
			"exec",
			dbConfigId
		);
		if (res.err) {
			agentsLogger.error("materializer_quiet_named_controller_refresh_failed", {
				err: res.err,
				agentKeys: refresh.agentKeys,
			});
			continue;
		}
		for (const key of refresh.agentKeys) invalidateAgent(key, dbConfigId);
		invalidatePrefix(`agents:list:${dbConfigId || "default"}:`);
	}
}

/**
 * Named-agent rows the summary table already holds, grouped by service
 * identity. No time bound: once a service is split it stays split for as long
 * as its named rows exist. `null` on error, so callers can tell "not split"
 * from "unknown" and avoid changing a service's identity on a failed read.
 */
async function fetchSplitState(dbConfigId?: string): Promise<SplitState | null> {
	const res = await withAgentNameColumn(() => intelligenceDataCollector(
		{
			query: `
				SELECT
					service_name,
					environment,
					cluster_id,
					agent_name,
					agent_key,
					workload_key,
					first_seen,
					last_seen
				FROM ${AGENTS_SUMMARY_TABLE} FINAL
				WHERE agent_name != ''
			`,
		},
		"query",
		dbConfigId
	), dbConfigId);
	if (res.err || !Array.isArray(res.data)) {
		agentsLogger.error("materializer_split_services_lookup_failed", {
			err: res.err,
		});
		return null;
	}
	const state: SplitState = { byService: new Map(), workloads: new Set() };
	for (const r of res.data as Array<{
		service_name: string;
		environment: string;
		cluster_id: string;
		agent_name: string;
		agent_key: string;
		workload_key: string;
		first_seen: string;
		last_seen: string;
	}>) {
		const cluster = r.cluster_id || "default";
		const identity = serviceIdentity(
			cluster,
			normalizeDeploymentEnvironment(r.environment),
			r.service_name
		);
		const rows = state.byService.get(identity) || [];
		rows.push({
			agent_key: r.agent_key,
			agent_name: r.agent_name,
			workload_key: r.workload_key || "",
			first_seen: String(r.first_seen || ""),
			last_seen: String(r.last_seen || ""),
		});
		state.byService.set(identity, rows);
		if (r.workload_key) state.workloads.add(`${cluster}|${r.workload_key}`);
	}
	return state;
}

/**
 * Coding-agent discovery — separate pass so it stays decoupled from the
 * SDK/controller path. We group raw spans by `coding_agent.client` (mirror
 * of `gen_ai.agent.name`) and emit one summary row per vendor under the
 * synthetic cluster id `coding`. Per-user / per-session detail lives in
 * the dedicated coding-agent dashboards.
 *
 * Why one row per vendor (not per session, repo, or user): the /agents
 * page is a fleet view. A workspace running 50 Claude Code sessions a
 * day shouldn't crowd the page out with 50 rows; it should show one
 * "Claude Code" row whose detail page drills into sessions/users/cost.
 */
/**
 * Optional window override. When omitted (the materializer's
 * canonical call site) the query falls back to a fixed last-24h
 * window — what the agents-hub card has always shown.
 *
 * When the caller passes a window (the live recompute path used by
 * `listAgents` when the user picks a non-default top-right time
 * filter), we honour those bounds instead. This is what makes the
 * hub's Sessions / Users / Cost numbers stay in sync with the
 * Sessions / Users / Dashboard tabs once the user changes the time
 * range.
 */
export interface CodingAgentDiscoveryWindow {
	timeStart?: string;
	timeEnd?: string;
}

function escapeTimestamp(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function buildCodingWindowClause(
	window: CodingAgentDiscoveryWindow | undefined
): string {
	const start = window?.timeStart;
	const end = window?.timeEnd;
	if (!start && !end) {
		return "Timestamp >= now() - INTERVAL 24 HOUR";
	}
	const clauses: string[] = [];
	if (start) {
		clauses.push(
			`Timestamp >= parseDateTimeBestEffort('${escapeTimestamp(start)}')`
		);
	}
	if (end) {
		clauses.push(
			`Timestamp <= parseDateTimeBestEffort('${escapeTimestamp(end)}')`
		);
	}
	if (clauses.length === 0) {
		// Caller passed an empty window — fall back to the 24h default
		// rather than dropping the time predicate entirely (which would
		// scan the whole table and silently inflate the rollup).
		return "Timestamp >= now() - INTERVAL 24 HOUR";
	}
	return clauses.join(" AND ");
}

/**
 * Live recompute of the hub-card Coding Agents rollup over an
 * arbitrary time window. Used by `listAgents` when the user's
 * top-right time filter is something other than the materializer's
 * fixed 24h. We deliberately call into the same query path as the
 * materializer (one row per vendor; per chat, the root's
 * session.cost_usd when present, otherwise the sum of non-root turn
 * costs) so the hub numbers can never disagree with the Sessions /
 * Users / Dashboard tabs for the same window.
 */
export async function recomputeCodingAgentsForWindow(
	window: CodingAgentDiscoveryWindow,
	dbConfigId?: string
): Promise<DiscoveredAgent[]> {
	return discoverCodingAgents(dbConfigId, window);
}

/**
 * Coding-agent rollups are ClickHouse SQL (`coding_agent.*`, `greatest()`).
 * Tempo/Jaeger sampling drops session/cost/edit stats and diverges from
 * `/coding-agents`. SDK/controller discovery may still use the traces adapter.
 */
async function resolveCodingClickHouseDbConfigId(
	dbConfigId?: string
): Promise<string | undefined> {
	if (!dbConfigId) return undefined;
	try {
		const { getDBConfigByIdInternal } = await import("@/lib/db-config");
		const dbConfig = await getDBConfigByIdInternal({ id: dbConfigId });
		const { resolveCodingAgentsClickHouseDbConfigId } = await import(
			"@/lib/platform/coding-agents/source"
		);
		const routed = await resolveCodingAgentsClickHouseDbConfigId({
			environment: dbConfig?.environment,
			projectId: dbConfig?.projectId ?? null,
			dbConfigId,
		});
		return routed || dbConfigId;
	} catch (err) {
		agentsLogger.error("materializer_coding_db_resolve_failed", {
			err,
			dbConfigId,
		});
		return dbConfigId;
	}
}

async function discoverCodingAgents(
	dbConfigId?: string,
	window?: CodingAgentDiscoveryWindow
): Promise<DiscoveredAgent[]> {
	const codingDbConfigId = await resolveCodingClickHouseDbConfigId(dbConfigId);
	const { resolveTracesTableRef } = await import(
		"@/lib/platform/connectors/datasource/clickhouse/direct-read"
	);
	const tracesTable = await resolveTracesTableRef(codingDbConfigId);

	// Cost rollup notes:
	//   * `coding_agent.session.cost_usd` is only stamped on the
	//     session-root span at sessionEnd. Active / still-running
	//     sessions don't have it yet, so summing on it alone makes the
	//     hub show $0.00 even when LLM-turn spans show real cost.
	//   * `gen_ai.usage.cost` lives on per-turn LLM spans (Cursor
	//     estimates from text length × static pricing; Claude Code
	//     uses authoritative provider numbers).
	//
	// We take the root's session total when present and otherwise sum
	// the non-root (per-turn) costs — exactly how the per-session list
	// does it — so an authoritative session-end total wins and a
	// turn-by-turn estimate keeps the row non-zero in the meantime. The
	// root also carries its total as gen_ai.usage.cost, so it is left
	// out of that sum. Active-user rollup also moves to
	// `gen_ai.user.name` (which the CLI stamps as a resource attr) so
	// it stops returning 0 when the per-span `user.id` isn't set.
	// Materialize over CHAT_ID (= coalesce(parent_id, session_id)) so
	// the hub stats agree with the Sessions list:
	//   - 1 parent chat + N subagents = 1 session in both views
	//   - cost is the root's authoritative
	//     `coding_agent.session.cost_usd` when present, otherwise the
	//     sum of the chat's non-root spans
	//   - active_users stores the *raw* distinct-user count. The
	//     COHORT_K_FLOOR mask used to live here, but it ran before
	//     auth context was even resolved, so a single-developer OSS
	//     install would always read 0. The hub already requires org
	//     membership; the deeper /coding-agents views apply the floor
	//     to per-user breakdowns where it's actually a privacy boundary.
	// Implementation note: the natural shape here is a nested rollup
	// (per_session → per_chat → per_vendor). We tried that — but
	// ClickHouse aggressively inlines subqueries, which made
	// `argMax(client_version, last_seen)` collapse to
	// `argMax(argMax(...), max(Timestamp))` and fail with
	// `ILLEGAL_AGGREGATION`. The same inlining bites WITH-style CTEs.
	// So we collapse to one pass: chat_id is a per-row expression
	// (coalesce of parent_id and session_id, both raw map lookups),
	// so we can GROUP BY (vendor, chat_id) directly. session-level
	// aggregation isn't needed because each (chat_id, session_id)
	// shares the same vendor, and cost is rolled up per chat anyway.
	// The chat_id rollup MUST mirror queries.ts CHAT_ID_EXPR so the hub
	// row counts agree with the Sessions list. New vendors should fold
	// into the per-row coalesce here, NOT introduce a second discovery
	// pass. Claude Code's native exporter sets `session.id` (plain,
	// without the `coding_agent.` prefix); we fall through to it so a
	// CLAUDE_CODE_ENABLE_TELEMETRY=1-only install (no openlit plugin)
	// still appears in the hub.
	// Per-span vendor expression: lets us GROUP BY (chat_id, vendor)
	// so a chat id legitimately hosting spans from two vendors (Claude
	// Code launched inside a Cursor terminal — both hooks fire under
	// the host's chat id) yields TWO hub rows, one per vendor. Without
	// this split the per-vendor user/cost counts inherit whichever
	// vendor's spans happened to dominate the chat id and the user
	// sees Cursor traffic counted against the Claude Code agent (or
	// vice versa). The expression must mirror queries.ts PER_SPAN_VENDOR_EXPR.
	const perSpanVendor = `
		coalesce(
			nullIf(SpanAttributes['coding_agent.client'], ''),
			nullIf(ResourceAttributes['gen_ai.agent.name'], ''),
			nullIf(ResourceAttributes['service.name'], '')
		)
	`;
	const query = `
		SELECT
			vendor,
			argMax(client_version, chat_last_seen) AS client_version,
			min(chat_first_seen) AS first_seen,
			max(chat_last_seen) AS last_seen,
			uniqExact(chat_id) AS session_count_24h,
			sum(chat_cost) AS cost_usd_24h,
			uniqExactIf(user_id, user_id != '') AS active_users_24h,
			sum(chat_lines_added) AS lines_added_24h,
			sum(chat_lines_removed) AS lines_removed_24h,
			sum(chat_lines_accepted) AS lines_accepted_24h,
			sum(chat_lines_rejected) AS lines_rejected_24h,
			sum(chat_edit_accept) AS edit_accept_24h,
			sum(chat_edit_reject) AS edit_reject_24h,
			sum(chat_commit_count) AS commit_count_24h,
			sum(chat_pr_count) AS pr_count_24h
		FROM (
			SELECT
				${perSpanVendor} AS vendor,
				coalesce(
					nullIf(ResourceAttributes['coding_agent.agent.parent_id'], ''),
					nullIf(SpanAttributes['coding_agent.agent.parent_id'], ''),
					nullIf(SpanAttributes['coding_agent.session.id'], ''),
					nullIf(ResourceAttributes['coding_agent.session.id'], ''),
					nullIf(SpanAttributes['session.id'], ''),
					nullIf(ResourceAttributes['session.id'], '')
				) AS chat_id,
				-- session-end cost wins when present, otherwise sum of
				-- per-turn cost estimates. The root span carries the
				-- session total as both coding_agent.session.cost_usd and
				-- gen_ai.usage.cost, so the per-turn sum skips it (same
				-- dedupe as the cost_usd column in coding-agents/queries.ts).
				coalesce(
					nullIf(toFloat64OrZero(anyIf(
						SpanAttributes['coding_agent.session.cost_usd'],
						SpanName = 'coding_agent.session'
					)), 0),
					sumOrNull(if(
						SpanName != 'coding_agent.session',
						toFloat64OrZero(SpanAttributes['gen_ai.usage.cost']),
						0
					))
				) AS chat_cost,
				-- Per-chat code-change rollups. The greatest(session-
				-- rollup-attr, per-edit-decision-sum) pattern mirrors
				-- queries.ts (and the materializer's cost expression)
				-- so the hub agrees with the per-session list for
				-- both Codex (no SessionEnd) and in-flight CC / Cursor
				-- sessions.
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.lines.added'])),
					toInt64(sumIf(
						toInt64OrZero(SpanAttributes['coding_agent.edit.lines.added']),
						SpanName = 'coding_agent.edit.decision'
					))
				) AS chat_lines_added,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.lines.removed'])),
					toInt64(sumIf(
						toInt64OrZero(SpanAttributes['coding_agent.edit.lines.removed']),
						SpanName = 'coding_agent.edit.decision'
					))
				) AS chat_lines_removed,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.lines.accepted'])),
					toInt64(sumIf(
						toInt64OrZero(SpanAttributes['coding_agent.edit.lines.added']),
						SpanName = 'coding_agent.edit.decision'
							AND SpanAttributes['coding_agent.edit.decision'] IN ('accept', 'auto_accepted')
					))
				) AS chat_lines_accepted,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.lines.rejected'])),
					toInt64(sumIf(
						toInt64OrZero(SpanAttributes['coding_agent.edit.lines.added']),
						SpanName = 'coding_agent.edit.decision'
							AND SpanAttributes['coding_agent.edit.decision'] = 'reject'
					))
				) AS chat_lines_rejected,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.edit.accept_count'])),
					toInt64(countIf(
						SpanName = 'coding_agent.edit.decision'
							AND SpanAttributes['coding_agent.edit.decision'] IN ('accept', 'auto_accepted')
					))
				) AS chat_edit_accept,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.edit.reject_count'])),
					toInt64(countIf(
						SpanName = 'coding_agent.edit.decision'
							AND SpanAttributes['coding_agent.edit.decision'] = 'reject'
					))
				) AS chat_edit_reject,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.commit_count'])),
					toInt64(countIf(SpanName = 'coding_agent.git.commit'))
				) AS chat_commit_count,
				greatest(
					max(toInt64OrZero(SpanAttributes['coding_agent.session.pr_count'])),
					toInt64(countIf(SpanName = 'coding_agent.git.pull_request'))
				) AS chat_pr_count,
				coalesce(
					nullIf(any(SpanAttributes['gen_ai.user.name']), ''),
					nullIf(any(ResourceAttributes['gen_ai.user.name']), ''),
					nullIf(any(ResourceAttributes['user.email']), ''),
					nullIf(any(SpanAttributes['user.email']), ''),
					''
				) AS user_id,
				min(Timestamp) AS chat_first_seen,
				max(Timestamp) AS chat_last_seen,
				argMax(SpanAttributes['coding_agent.client.version'], Timestamp) AS client_version
			FROM ${tracesTable}
			WHERE ${buildCodingWindowClause(window)}
				AND (
					SpanAttributes['coding_agent.session.id'] != ''
					OR ResourceAttributes['coding_agent.session.id'] != ''
					-- Native Claude Code OTel: signed by service.name and
					-- a plain session.id attribute. Without this branch a
					-- CLAUDE_CODE_ENABLE_TELEMETRY=1-only install would
					-- never reach the hub.
					OR (
						ResourceAttributes['service.name'] = 'claude-code'
						AND (SpanAttributes['session.id'] != '' OR ResourceAttributes['session.id'] != '')
					)
				)
			GROUP BY chat_id, ${perSpanVendor}
			HAVING vendor != ''
		) per_chat
		GROUP BY vendor
		HAVING vendor != ''
	`;

	const res = await intelligenceDataCollector(
		{ query },
		"query",
		codingDbConfigId
	);
	if (res.err) {
		agentsLogger.error("materializer_coding_discovery_failed", {
			err: res.err,
		});
		return [];
	}
	const rows = (res.data as Array<{
		vendor: string;
		client_version: string;
		first_seen: string;
		last_seen: string;
		session_count_24h: number;
		cost_usd_24h: number;
		active_users_24h: number;
		lines_added_24h: number;
		lines_removed_24h: number;
		lines_accepted_24h: number;
		lines_rejected_24h: number;
		edit_accept_24h: number;
		edit_reject_24h: number;
		commit_count_24h: number;
		pr_count_24h: number;
	}>) || [];

	return rows
		.filter((row) => row.vendor)
		.map((row) => {
			const vendor = row.vendor as CodingAgentVendor;
			const cluster = "coding";
			const env = "default";
			// Per-vendor stable agent key. The detail page derives the
			// vendor from `service_name` since cluster is fixed.
			const agentKey = computeAgentKey(cluster, env, vendor);
			return {
				agent_key: agentKey,
				service_name: vendor,
				agent_name: "",
				environment: env,
				cluster_id: cluster,
				workload_key: "",
				source: "coding" as AgentSource,
				controller_service_id: "",
				controller_instance_id: "",
				sdk_version: row.client_version || "",
				sdk_language: "",
				first_seen: row.first_seen,
				last_seen: row.last_seen,
				instrumentation_status: "instrumented",
				controller_llm_providers: [],
				coding_agent_vendor: vendor,
				coding_session_count_24h: Number(row.session_count_24h || 0),
				coding_cost_usd_24h: Number(row.cost_usd_24h || 0),
				coding_active_users_24h: Number(row.active_users_24h || 0),
				coding_lines_added_24h: Number(row.lines_added_24h || 0),
				coding_lines_removed_24h: Number(row.lines_removed_24h || 0),
				coding_lines_accepted_24h: Number(row.lines_accepted_24h || 0),
				coding_lines_rejected_24h: Number(row.lines_rejected_24h || 0),
				coding_edit_accept_24h: Number(row.edit_accept_24h || 0),
				coding_edit_reject_24h: Number(row.edit_reject_24h || 0),
				coding_commit_count_24h: Number(row.commit_count_24h || 0),
				coding_pr_count_24h: Number(row.pr_count_24h || 0),
			};
		});
}

function earliest(a: string, b: string): string {
	if (!a) return b;
	if (!b) return a;
	return new Date(a).getTime() <= new Date(b).getTime() ? a : b;
}

function latest(a: string, b: string): string {
	if (!a) return b;
	if (!b) return a;
	return new Date(a).getTime() >= new Date(b).getTime() ? a : b;
}

function parseResourceAttributes(
	raw: Record<string, string> | string[][] | null | undefined
): Record<string, string> {
	if (!raw) return {};
	if (Array.isArray(raw)) {
		const out: Record<string, string> = {};
		for (const pair of raw) {
			if (Array.isArray(pair) && pair.length >= 2) {
				out[String(pair[0])] = String(pair[1]);
			}
		}
		return out;
	}
	if (typeof raw === "object") {
		return raw as Record<string, string>;
	}
	return {};
}

interface RequestCountRow {
	agent_key: string;
	request_count_24h: number;
}

/**
 * 24h request counts by agent_key. Keys whose count query failed are pushed
 * to `failed` (left out of the map) so the caller can keep the saved count
 * instead of writing a false zero.
 */
async function fetchRequestCounts(
	agents: DiscoveredAgent[],
	dbConfigId?: string,
	failed: string[] = []
): Promise<Map<string, number>> {
	if (!agents.length) return new Map();

	const externalAdapter = await resolveExternalTracesAdapter(dbConfigId);
	if (externalAdapter) {
		const { fetchRequestCountsFromAdapter } = await import(
			"./external-discovery"
		);
		return fetchRequestCountsFromAdapter(externalAdapter, agents);
	}

	// Split coding agents from the rest. Their request_count is the
	// total number of spans observed under the vendor in the last 24h
	// (rolled up at discovery time as `session_count_24h`); the
	// classic per-service ServiceName query won't match because coding
	// agent spans come in under whatever service_name the host
	// pipeline reports, not the vendor identifier.
	const map = new Map<string, number>();
	const traditional = agents.filter(
		(a) => a.source !== "coding" && !a.agent_name
	);
	const namedAgents = agents.filter(
		(a) => a.source !== "coding" && !!a.agent_name
	);
	for (const coding of agents.filter((a) => a.source === "coding")) {
		map.set(coding.agent_key, coding.coding_session_count_24h || 0);
	}
	if (!traditional.length && !namedAgents.length) return map;

	const tracesDbConfigId = await resolveCodingClickHouseDbConfigId(dbConfigId);
	const { resolveTracesTableRef } = await import(
		"@/lib/platform/connectors/datasource/clickhouse/direct-read"
	);
	const tracesTable = await resolveTracesTableRef(tracesDbConfigId);

	if (namedAgents.length) {
		const ok = await fetchNamedAgentRequestCounts(
			namedAgents,
			tracesTable,
			tracesDbConfigId,
			map
		);
		if (!ok) failed.push(...namedAgents.map((a) => a.agent_key));
	}
	if (!traditional.length) return map;

	const serviceNames = Array.from(new Set(traditional.map((a) => a.service_name)));
	const namesList = serviceNames.map((n) => `'${escape(n)}'`).join(", ");
	const query = `
		SELECT
			ServiceName AS service_name,
			${DEPLOYMENT_ENV_SQL} AS environment,
			if(ResourceAttributes['k8s.cluster.name'] != '', ResourceAttributes['k8s.cluster.name'], 'default') AS cluster_id,
			count() AS request_count_24h
		FROM ${tracesTable}
		WHERE Timestamp >= now() - INTERVAL 24 HOUR
			AND ServiceName IN (${namesList})
		GROUP BY service_name, environment, cluster_id
	`;
	const res = await intelligenceDataCollector({ query }, "query", tracesDbConfigId);
	if (res.err) {
		agentsLogger.error("materializer_request_count_failed", {
			err: res.err,
		});
		failed.push(...traditional.map((a) => a.agent_key));
		return map;
	}
	const rows = (res.data as Array<{
		service_name: string;
		environment: string;
		cluster_id: string;
		request_count_24h: number;
	}>) || [];
	for (const r of rows) {
		const key = computeAgentKey(
			r.cluster_id || "default",
			r.environment || "default",
			r.service_name
		);
		map.set(key, Number(r.request_count_24h || 0));
	}
	return map;
}

/**
 * Request counts for agents split out of a shared service, in one grouped
 * query. Each trace is attributed to its agents with the same rule the
 * snapshot and detail views use (TRACE_AGENT_NAMES_SQL, scoped by service,
 * environment and cluster), and all of the trace's spans in that deployment
 * count toward each of its agents once. Returns false when the query failed.
 */
async function fetchNamedAgentRequestCounts(
	agents: DiscoveredAgent[],
	tracesTable: string,
	tracesDbConfigId: string | undefined,
	map: Map<string, number>
): Promise<boolean> {
	const wanted = new Set(agents.map((a) => a.agent_key));
	const serviceNames = Array.from(new Set(agents.map((a) => a.service_name)));
	const namesList = serviceNames.map((n) => `'${escape(n)}'`).join(", ");
	const query = `
		SELECT
			service_name,
			environment,
			cluster_id,
			agent_name,
			sum(trace_spans) AS request_count_24h
		FROM (
			SELECT
				ServiceName AS service_name,
				${DEPLOYMENT_ENV_SQL} AS environment,
				${CLUSTER_ID_SQL} AS cluster_id,
				TraceId,
				${TRACE_AGENT_NAMES_SQL} AS names,
				count() AS trace_spans
			FROM ${tracesTable}
			WHERE Timestamp >= now() - INTERVAL 24 HOUR
				AND ServiceName IN (${namesList})
			GROUP BY service_name, environment, cluster_id, TraceId
		)
		ARRAY JOIN names AS agent_name
		GROUP BY service_name, environment, cluster_id, agent_name
	`;
	const res = await intelligenceDataCollector({ query }, "query", tracesDbConfigId);
	if (res.err) {
		agentsLogger.error("materializer_named_agent_request_count_failed", {
			err: res.err,
		});
		return false;
	}
	for (const agent of agents) map.set(agent.agent_key, 0);
	for (const r of (res.data as Array<{
		service_name: string;
		environment: string;
		cluster_id: string;
		agent_name: string;
		request_count_24h: number | string;
	}>) || []) {
		const key = computeAgentKey(
			r.cluster_id || "default",
			r.environment || "default",
			r.service_name,
			r.agent_name
		);
		if (!wanted.has(key)) continue;
		// Several raw environment labels can fold into one deployment.
		map.set(key, (map.get(key) || 0) + Number(r.request_count_24h || 0));
	}
	return true;
}

/** Saved 24h request counts, used when a fresh count could not be read. */
async function fetchSavedRequestCounts(
	agentKeys: string[],
	dbConfigId?: string
): Promise<Map<string, number>> {
	const map = new Map<string, number>();
	const keys = agentKeys.map((k) => `'${escape(k)}'`).join(", ");
	const res = await intelligenceDataCollector(
		{
			query: `
				SELECT agent_key, request_count_24h
				FROM ${AGENTS_SUMMARY_TABLE} FINAL
				WHERE agent_key IN (${keys})
			`,
		},
		"query",
		dbConfigId
	);
	if (res.err) {
		agentsLogger.error("materializer_saved_request_count_failed", {
			err: res.err,
		});
		return map;
	}
	for (const r of (res.data as RequestCountRow[]) || []) {
		map.set(r.agent_key, Number(r.request_count_24h || 0));
	}
	return map;
}

export interface MaterializeResult {
	processed: number;
	newVersions: number;
	errors: number;
}

interface SummaryUpsertRow {
	agent_key: string;
	service_name: string;
	agent_name: string;
	environment: string;
	cluster_id: string;
	workload_key: string;
	source: AgentSource;
	controller_service_id: string;
	controller_instance_id: string;
	primary_model: string;
	models: string[];
	providers: string[];
	tool_names: string[];
	tool_count: number;
	request_count_24h: number;
	current_version_hash: string;
	current_version_number: number;
	sdk_version: string;
	sdk_language: string;
	instrumentation_status: string;
	last_materialized_at: string;
	first_seen: string;
	last_seen: string;
	updated_at: string;
	// Populated only on coding-agent rows. Kept inline (not a separate
	// table) so the existing SELECTs already get them for free.
	coding_agent_vendor: string;
	coding_session_count_24h: number;
	coding_cost_usd_24h: number;
	coding_active_users_24h: number;
	coding_lines_added_24h: number;
	coding_lines_removed_24h: number;
	coding_lines_accepted_24h: number;
	coding_lines_rejected_24h: number;
	coding_edit_accept_24h: number;
	coding_edit_reject_24h: number;
	coding_commit_count_24h: number;
	coding_pr_count_24h: number;
}

function toClickHouseTimestamp(value: string | Date | number | undefined): string {
	// openlit_agents_summary uses plain ClickHouse DateTime columns (second
	// precision), so we have to emit `YYYY-MM-DD HH:mm:ss` -- milliseconds make
	// the JSONEachRow parser bail with `Cannot parse input: expected '"' before
	// ".SSS"`. We also treat ClickHouse-formatted strings as UTC (their actual
	// timezone) instead of round-tripping through `new Date(string)`, which
	// would coerce the space-separated form to local time on some Node builds.
	if (typeof value === "string") {
		const m = value.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
		if (m) return `${m[1]} ${m[2]}`;
	}
	const d = value ? new Date(value) : new Date();
	const valid = !Number.isNaN(d.getTime()) ? d : new Date();
	return valid.toISOString().slice(0, 19).replace("T", " ");
}

interface MaterializeOptions {
	dbConfigId?: string;
	/** Limit work to a single agent_key when only one agent needs a refresh. */
	agentKeyFilter?: string;
	/** Limit work to a single service/env/cluster (and agent) when forced via API. */
	scope?: {
		serviceName: string;
		environment?: string;
		clusterId?: string;
		agentName?: string;
	};
	lookbackMinutes?: number;
}

export async function materializeAgents(
	options: MaterializeOptions = {}
): Promise<MaterializeResult> {
	const { dbConfigId, agentKeyFilter, scope, lookbackMinutes } = options;
	let discovered: DiscoveredAgent[];

	if (scope?.serviceName) {
		const env = normalizeDeploymentEnvironment(scope.environment);
		const cluster = scope.clusterId || "default";
		const key = computeAgentKey(
			cluster,
			env,
			scope.serviceName,
			scope.agentName
		);
		// Look for the agent in BOTH discovery pipelines, not just the SDK
		// one. The detail page's "Refresh" button calls
		// /api/agents/[agentKey]/refresh which passes the saved scope of
		// the agent it was viewing — for a coding agent that's
		// (service=cursor, cluster=coding). Only checking discoverAgents
		// here meant the SDK pipeline would (correctly) report no match,
		// the code would fall through to the SDK placeholder branch below,
		// and we'd insert a phantom `source='sdk'` row into
		// openlit_agents_summary that overwrites the legitimate
		// `source='coding'` row on the next FINAL read. The UI then
		// renders the SDK Overview/Dashboard/Monitoring layout for what
		// is in fact a coding agent. See agent-guides/coding-agents-hook.md §10.
		const [sdkAll, codingAll] = await Promise.all([
			discoverAgents(dbConfigId, scope.clusterId),
			discoverCodingAgents(dbConfigId),
		]);
		const match =
			sdkAll.find((a) => a.agent_key === key) ||
			codingAll.find((a) => a.agent_key === key);
		if (match) {
			discovered = [match];
		} else {
			// Refuse to manufacture a placeholder. The historical intent
			// was "still derive a snapshot when a forced materialize
			// arrives before any spans" — but in practice the API only
			// reaches this branch for refresh calls on agents that
			// already exist, and the placeholder's `source='sdk'`
			// silently clobbered legitimate coding rows. If a refresh
			// hits before any spans arrive, the caller will simply see
			// an unchanged snapshot until the next cron tick discovers
			// the spans — which is what the operator expects.
			discovered = [];
		}
	} else if (agentKeyFilter) {
		const all = await discoverAgents(dbConfigId);
		const codingAll = await discoverCodingAgents(dbConfigId);
		const match =
			all.find((a) => a.agent_key === agentKeyFilter) ||
			codingAll.find((a) => a.agent_key === agentKeyFilter);
		discovered = match ? [match] : [];
	} else {
		const [traditional, coding] = await Promise.all([
			discoverAgents(dbConfigId),
			discoverCodingAgents(dbConfigId),
		]);
		discovered = [...traditional, ...coding];
	}

	if (!discovered.length) {
		return { processed: 0, newVersions: 0, errors: 0 };
	}

	// Apply per-tick cap with round-robin cursor for the broad-discovery
	// path. Single-agent invocations (scope / agentKeyFilter) ignore the cap
	// because they're already bounded to one agent. Sorting by agent_key
	// makes the cursor deterministic across ticks.
	const isBroadDiscovery = !agentKeyFilter && !scope?.serviceName;
	if (isBroadDiscovery && discovered.length > MAX_AGENTS_PER_TICK) {
		discovered.sort((a, b) => a.agent_key.localeCompare(b.agent_key));
		const cursorKey = `${dbConfigId || "default"}`;
		const cursor = _materializeCursor.get(cursorKey) || 0;
		const end = Math.min(cursor + MAX_AGENTS_PER_TICK, discovered.length);
		const slice = discovered.slice(cursor, end);
		// Wrap to the front when we fall short of MAX_AGENTS_PER_TICK so the
		// tick still uses its full budget on small backlogs.
		if (slice.length < MAX_AGENTS_PER_TICK && cursor > 0) {
			const remaining = MAX_AGENTS_PER_TICK - slice.length;
			slice.push(...discovered.slice(0, Math.min(remaining, cursor)));
		}
		const nextCursor = end >= discovered.length ? 0 : end;
		_materializeCursor.set(cursorKey, nextCursor);
		discovered = slice;
	}

	const failedCountKeys: string[] = [];
	const requestCounts = await fetchRequestCounts(
		discovered,
		dbConfigId,
		failedCountKeys
	);
	// A failed count query must not overwrite the saved count with zero.
	const savedCounts = failedCountKeys.length
		? await fetchSavedRequestCounts(failedCountKeys, dbConfigId)
		: null;
	// One round-trip for the entire batch instead of one per agent in the
	// "no GenAI activity" fallback path.
	const latestVersionsByKey = await getLatestVersionsBatch(
		discovered.map((a) => a.agent_key),
		dbConfigId
	);

	// Correlation boundary: resolve once whether the project's logs signal lives
	// in this built-in ClickHouse store. When it doesn't, deriveSnapshot skips
	// the trace->logs tool-definition enrichment instead of querying the wrong
	// store. Never fails materialization; defaults to correlatable on error.
	let logsCorrelatable = false;
	try {
		// Dynamic import keeps the auth/session (jose) chain out of the agents
		// module graph; it is only pulled at materialization time.
		const { isSignalServedByBuiltInClickHouse } = await import(
			"@/lib/telemetry-source"
		);
		logsCorrelatable = await isSignalServedByBuiltInClickHouse("logs", {
			dbConfigId,
		});
	} catch {
		// Unknown routing is not permission to query ClickHouse logs. Snapshot
		// derivation can proceed without the optional trace-to-log enrichment.
		logsCorrelatable = false;
	}

	let processed = 0;
	let newVersions = 0;
	let errors = 0;
	const summaryRows: SummaryUpsertRow[] = [];
	// Split services with a named agent that failed this tick: their old
	// service-level row is kept until every agent row has been written.
	const failedSplitServices: ServiceTuple[] = [];

	for (const agent of discovered) {
		try {
			// Coding agents don't have a versioned system prompt
			// (their "version" is the vendor's CLI version) so we
			// skip snapshot derivation entirely. Saves one round-trip
			// per coding row per tick and avoids polluting
			// agent_versions with rows that have no system_prompt.
			const snapshot = agent.source === "coding"
				? null
				: await (async () => {
					const externalAdapter = await resolveExternalTracesAdapter(
						dbConfigId
					);
					if (externalAdapter) {
						const { deriveSnapshotFromAdapter } = await import(
							"./external-discovery"
						);
						return deriveSnapshotFromAdapter(externalAdapter, {
							serviceName: agent.service_name,
							environment: agent.environment,
							clusterId: agent.cluster_id,
							lookbackMinutes,
						});
					}
					return deriveSnapshot({
						serviceName: agent.service_name,
						agentName: agent.agent_name,
						environment: agent.environment,
						clusterId: agent.cluster_id,
						lookbackMinutes,
						dbConfigId,
						logsCorrelatable,
					});
				})();

			let versionHash = "";
			let versionNumber = 0;
			let primaryModel = "";
			let models: string[] = [];
			let providers: string[] = [];
			let toolNames: string[] = [];
			let toolCount = 0;

			if (snapshot) {
				const upsertRes = await upsertVersion(snapshot, dbConfigId);
				versionHash = snapshot.version_hash;
				versionNumber = upsertRes.versionNumber;
				if (upsertRes.isNewVersion) newVersions += 1;
				primaryModel = snapshot.primary_model;
				models = snapshot.models;
				providers = snapshot.providers;
				toolNames = snapshot.tools.map((t) => t.name);
				toolCount = snapshot.tools.length;
			} else {
				const latestVersion = latestVersionsByKey.get(agent.agent_key);
				if (latestVersion) {
					versionHash = latestVersion.version_hash;
					versionNumber = latestVersion.version_number;
					primaryModel = latestVersion.primary_model;
					models = latestVersion.models;
					providers = latestVersion.providers;
					toolNames = latestVersion.tools.map((t) => t.name);
					toolCount = latestVersion.tools.length;
				}
			}

			// Union controller-detected providers (from process import-scan)
			// with any trace-derived providers. This is what populates provider
			// logos on the agents table for freshly-discovered controller
			// workloads that haven't emitted GenAI spans yet, and for SDK
			// workloads where the controller saw the import but the snapshot
			// window did not yet contain a request.
			//
			// mergeProviders canonicalizes names across the two vocabularies
			// (controller short names vs OTel semconv names, e.g. "gemini" vs
			// "gcp.gemini") so the same provider doesn't appear twice with only
			// one matching a logo.
			providers = mergeProviders(providers, agent.controller_llm_providers);

			const requestCount24h =
				requestCounts.get(agent.agent_key) ??
				savedCounts?.get(agent.agent_key) ??
				0;
			summaryRows.push({
				agent_key: agent.agent_key,
				service_name: agent.service_name,
				agent_name: agent.agent_name || "",
				environment: agent.environment,
				cluster_id: agent.cluster_id,
				workload_key: agent.workload_key,
				source: agent.source,
				controller_service_id: agent.controller_service_id,
				controller_instance_id: agent.controller_instance_id,
				primary_model: primaryModel,
				models,
				providers,
				tool_names: toolNames,
				tool_count: toolCount,
				request_count_24h: requestCount24h,
				current_version_hash: versionHash,
				current_version_number: versionNumber,
				sdk_version: agent.sdk_version,
				sdk_language: agent.sdk_language,
				instrumentation_status: agent.instrumentation_status || "discovered",
				last_materialized_at: toClickHouseTimestamp(new Date()),
				first_seen: toClickHouseTimestamp(agent.first_seen),
				last_seen: toClickHouseTimestamp(agent.last_seen),
				updated_at: toClickHouseTimestamp(new Date()),
				coding_agent_vendor: agent.coding_agent_vendor || "",
				coding_session_count_24h: agent.coding_session_count_24h || 0,
				coding_cost_usd_24h: agent.coding_cost_usd_24h || 0,
				coding_active_users_24h: agent.coding_active_users_24h || 0,
				coding_lines_added_24h: agent.coding_lines_added_24h || 0,
				coding_lines_removed_24h: agent.coding_lines_removed_24h || 0,
				coding_lines_accepted_24h: agent.coding_lines_accepted_24h || 0,
				coding_lines_rejected_24h: agent.coding_lines_rejected_24h || 0,
				coding_edit_accept_24h: agent.coding_edit_accept_24h || 0,
				coding_edit_reject_24h: agent.coding_edit_reject_24h || 0,
				coding_commit_count_24h: agent.coding_commit_count_24h || 0,
				coding_pr_count_24h: agent.coding_pr_count_24h || 0,
			});
			processed += 1;
		} catch (err) {
			errors += 1;
			if (agent.agent_name) {
				failedSplitServices.push({
					service_name: agent.service_name,
					environment: agent.environment,
					cluster_id: agent.cluster_id,
				});
			}
			agentsLogger.error("materializer_agent_failed", {
				err,
				serviceName: agent.service_name,
				agentKey: agent.agent_key,
			});
		}
	}

	if (summaryRows.length) {
		// Safety net for the SDK-clobbers-coding bug. Before we INSERT,
		// check whether any of the rows we are about to write would
		// overwrite an existing `source='coding'` row with a non-coding
		// source under the same agent_key. The ReplacingMergeTree dedup
		// is by agent_key alone, so a stray `source='sdk'` write wins on
		// the next FINAL read and the detail page flips layout. If we
		// detect this, drop the offending rows and log loudly — the
		// upstream code path is the bug, but we refuse to corrupt state
		// regardless. See agent-guides/coding-agents-hook.md §10 for the structural
		// fix chain.
		const nonCodingKeys = summaryRows
			.filter((r) => r.source !== "coding")
			.map((r) => r.agent_key);
		if (nonCodingKeys.length > 0) {
			const escaped = nonCodingKeys
				.map((k) => `'${k.replace(/'/g, "''")}'`)
				.join(", ");
			const conflictRes = await intelligenceDataCollector(
				{
					query: `
						SELECT agent_key
						FROM ${AGENTS_SUMMARY_TABLE} FINAL
						WHERE agent_key IN (${escaped}) AND source = 'coding'
					`,
				},
				"query",
				dbConfigId
			);
			if (!conflictRes.err && Array.isArray(conflictRes.data)) {
				const codingKeys = new Set(
					(conflictRes.data as Array<{ agent_key: string }>).map(
						(r) => r.agent_key
					)
				);
				if (codingKeys.size > 0) {
					const before = summaryRows.length;
					const filtered = summaryRows.filter(
						(r) => r.source === "coding" || !codingKeys.has(r.agent_key)
					);
					if (filtered.length !== before) {
						agentsLogger.error("materializer_blocked_coding_clobber", {
							droppedRowCount: before - filtered.length,
							agentKeys: Array.from(codingKeys),
						});
						summaryRows.length = 0;
						summaryRows.push(...filtered);
					}
				}
			}
		}

		if (!summaryRows.length) {
			return { processed, newVersions, errors };
		}

		const res = await withAgentNameColumn(
			() =>
				intelligenceDataCollector(
					{ table: AGENTS_SUMMARY_TABLE, values: summaryRows },
					"insert",
					dbConfigId
				),
			dbConfigId
		);
		const inserted = !res.err;
		if (res.err) {
			agentsLogger.error("materializer_summary_insert_failed", {
				err: res.err,
				rowCount: summaryRows.length,
			});
			errors += summaryRows.length;
		}
		// Bust cache for affected agents — readers see fresh data on next request.
		for (const row of summaryRows) {
			invalidateAgent(row.agent_key, dbConfigId);
		}
		// Listing pages cache by filters; nuke the entire list-cache namespace
		// for this tenant (cheap; entries are tiny).
		invalidatePrefix(`agents:list:${dbConfigId || "default"}:`);

		// Only after a successful write: the replacement named rows must be
		// persisted before the row they supersede is removed.
		if (inserted) {
			await purgeSupersededServiceRows(failedSplitServices, dbConfigId);
		}
	}

	await purgePlaceholderEnvironmentRows(dbConfigId);

	return { processed, newVersions, errors };
}

interface ServiceTuple {
	service_name: string;
	environment: string;
	cluster_id: string;
}

/**
 * Once a service is split into named agents, its old service-level row
 * (agent_name = '') would otherwise linger in the list next to the per-agent
 * rows. The split is read from the summary table itself, so only rows whose
 * named replacements are already persisted are removed, and a service-level
 * row re-inserted by an older, slower run is cleaned up on the next tick.
 *
 * Two shapes of superseded row are matched:
 * - same service / environment / cluster as the named rows;
 * - the controller's alias for the same workload (the controller can
 *   catalogue the process under a different service name than the SDK
 *   reports), matched by cluster + workload_key.
 *
 * Services with a named agent that failed this tick are left alone.
 */
async function purgeSupersededServiceRows(
	excluded: ServiceTuple[],
	dbConfigId?: string
): Promise<void> {
	const tuple = (r: ServiceTuple) =>
		`('${escape(r.service_name)}', '${escape(r.environment)}', '${escape(r.cluster_id || "default")}')`;
	const exclusion = excluded.length
		? `AND (s.service_name, s.environment, s.cluster_id) NOT IN (${Array.from(new Set(excluded.map(tuple))).join(", ")})
		   AND (n.service_name, n.environment, n.cluster_id) NOT IN (${Array.from(new Set(excluded.map(tuple))).join(", ")})`
		: "";
	const lookup = await intelligenceDataCollector(
		{
			query: `
				SELECT DISTINCT s.agent_key AS agent_key
				FROM ${AGENTS_SUMMARY_TABLE} AS s FINAL
				INNER JOIN (
					SELECT service_name, environment, cluster_id, workload_key
					FROM ${AGENTS_SUMMARY_TABLE} FINAL
					WHERE agent_name != ''
				) AS n
				ON s.cluster_id = n.cluster_id
				WHERE s.agent_name = ''
					AND s.source != 'coding'
					AND (
						(s.service_name = n.service_name AND s.environment = n.environment)
						OR (s.workload_key != '' AND s.workload_key = n.workload_key)
					)
					${exclusion}
			`,
		},
		"query",
		dbConfigId
	);
	if (lookup.err) {
		agentsLogger.error("materializer_purge_superseded_lookup_failed", {
			err: lookup.err,
		});
		return;
	}
	const keys = Array.isArray(lookup.data)
		? (lookup.data as Array<{ agent_key: string }>)
				.map((r) => r.agent_key)
				.filter(Boolean)
		: [];
	if (!keys.length) return;
	const escaped = keys.map((k) => `'${escape(k)}'`).join(", ");
	const res = await intelligenceDataCollector(
		{
			query: `
				ALTER TABLE ${AGENTS_SUMMARY_TABLE}
				DELETE WHERE agent_key IN (${escaped}) AND agent_name = ''
			`,
		},
		"query",
		dbConfigId
	);
	if (res.err) {
		agentsLogger.error("materializer_purge_superseded_failed", {
			err: res.err,
		});
		return;
	}
	for (const key of keys) invalidateAgent(key, dbConfigId);
	invalidatePrefix(`agents:list:${dbConfigId || "default"}:`);
}

/**
 * Remove summary (+ version) rows stamped with placeholder env labels that
 * now fold into `default`. Without this, ReplacingMergeTree keeps both the
 * old `local` agent_key and the new `default` one as separate apps.
 */
async function purgePlaceholderEnvironmentRows(
	dbConfigId?: string
): Promise<void> {
	const keysRes = await intelligenceDataCollector(
		{
			query: `
				SELECT agent_key
				FROM ${AGENTS_SUMMARY_TABLE} FINAL
				WHERE lower(environment) IN ('local', 'default_environment')
			`,
		},
		"query",
		dbConfigId
	);
	if (keysRes.err) {
		agentsLogger.error("materializer_purge_placeholder_env_lookup_failed", {
			err: keysRes.err,
		});
		return;
	}

	const keys = Array.isArray(keysRes.data)
		? (keysRes.data as Array<{ agent_key: string }>)
				.map((r) => r.agent_key)
				.filter(Boolean)
		: [];

	const summaryRes = await intelligenceDataCollector(
		{
			query: `
				ALTER TABLE ${AGENTS_SUMMARY_TABLE}
				DELETE WHERE lower(environment) IN ('local', 'default_environment')
			`,
		},
		"query",
		dbConfigId
	);
	if (summaryRes.err) {
		agentsLogger.error("materializer_purge_placeholder_env_summary_failed", {
			err: summaryRes.err,
		});
	}

	if (!keys.length) return;

	const escaped = keys.map((k) => `'${escape(k)}'`).join(", ");
	const versionsRes = await intelligenceDataCollector(
		{
			query: `
				ALTER TABLE ${AGENT_VERSIONS_TABLE}
				DELETE WHERE agent_key IN (${escaped})
			`,
		},
		"query",
		dbConfigId
	);
	if (versionsRes.err) {
		agentsLogger.error("materializer_purge_placeholder_env_versions_failed", {
			err: versionsRes.err,
		});
	}
}
