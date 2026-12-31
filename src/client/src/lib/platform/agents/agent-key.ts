/**
 * Leaf helpers for agent identity + cache invalidation.
 *
 * Extracted from `./index` so that `snapshot` and `materialize` can compute
 * agent keys / drop cached rows WITHOUT importing `./index`. `index` imports
 * `materialize`, and both `materialize` and `snapshot` previously imported
 * `computeAgentKey`/`invalidateAgent` back from `index`, forming an
 * index <-> materialize <-> snapshot import cycle. That latent cycle produced a
 * "Cannot access 'X' before initialization" TDZ once webpack chunked these
 * modules together in a production build. This module depends only on `crypto`
 * and the leaf `./cache`, so it breaks the cycle.
 */

import { createHash } from "crypto";
import { invalidate } from "./cache";

/** Drop the cached detail row for an agent so the next read is fresh. */
export function invalidateAgent(agentKey: string, dbConfigId?: string) {
	invalidate(`agents:detail:${dbConfigId || "default"}:${agentKey}`);
}

/**
 * Collapse placeholder / local-dev environment labels to `default` so SDK
 * sample apps don't create a noisy `local` dimension on agent identity.
 */
export function normalizeDeploymentEnvironment(
	environment?: string | null
): string {
	const env = (environment || "").trim();
	if (
		!env ||
		env.toLowerCase() === "local" ||
		env === "default_environment"
	) {
		return "default";
	}
	return env;
}

/**
 * ClickHouse predicate that treats empty / local-dev labels as `default`.
 */
export function deploymentEnvironmentSqlPredicate(
	environment: string | null | undefined,
	escape: (value: string) => string
): string {
	const env = normalizeDeploymentEnvironment(environment);
	if (env === "default") {
		return `(ResourceAttributes['deployment.environment'] IN ('default', 'local', 'default_environment', ''))`;
	}
	return `ResourceAttributes['deployment.environment'] = '${escape(env)}'`;
}

/**
 * Canonical agent name: surrounding whitespace is dropped everywhere (in
 * discovery, in keys and in SQL membership) so a padded name and its trimmed
 * form are the same agent.
 */
export function canonicalAgentName(agentName?: string | null): string {
	return String(agentName || "").trim();
}

/**
 * Compute the deterministic agent_key used as the URL slug + primary key.
 * Matches the formula used by the materializer.
 */
export function computeAgentKey(
	clusterId: string,
	environment: string,
	serviceName: string,
	agentName?: string
): string {
	const cluster = clusterId || "default";
	const env = normalizeDeploymentEnvironment(environment);
	const name = canonicalAgentName(agentName);
	// Service-level rows (no agent name) keep the original formula byte for
	// byte so their keys, URLs and version history are unchanged. Named
	// agents hash a JSON-encoded tuple under their own prefix: JSON escaping
	// keeps `a|b` + `c` distinct from `a` + `b|c`, and the prefix keeps every
	// named key out of the legacy `cluster|env|service` input space.
	const identity = name
		? `agent:v1:${JSON.stringify([cluster, env, serviceName, name])}`
		: `${cluster}|${env}|${serviceName}`;
	return createHash("sha1").update(identity).digest("hex").slice(0, 16);
}

/** Trimmed `gen_ai.agent.name` from the span's own attributes. */
export const SPAN_AGENT_NAME_SQL = `trimBoth(SpanAttributes['gen_ai.agent.name'])`;

/** Trimmed `gen_ai.agent.name` from the process (resource) attributes. */
export const RESOURCE_AGENT_NAME_SQL = `trimBoth(ResourceAttributes['gen_ai.agent.name'])`;

/** Cluster label used for agent identity (`default` when unset). */
export const CLUSTER_ID_SQL = `if(ResourceAttributes['k8s.cluster.name'] != '', ResourceAttributes['k8s.cluster.name'], 'default')`;

/**
 * Agent names a trace belongs to, as an array expression over a group of
 * spans from ONE trace. Span-level names win: when any span in the trace
 * carries `gen_ai.agent.name`, those names are the trace's agents and a
 * process-wide resource name is ignored (a shared process can declare a
 * default name and override it per agent on spans). Only when no span names
 * an agent does the resource name apply.
 */
export const TRACE_AGENT_NAMES_SQL = `if(
	notEmpty(groupUniqArrayIf(${SPAN_AGENT_NAME_SQL}, ${SPAN_AGENT_NAME_SQL} != '')),
	groupUniqArrayIf(${SPAN_AGENT_NAME_SQL}, ${SPAN_AGENT_NAME_SQL} != ''),
	groupUniqArrayIf(${RESOURCE_AGENT_NAME_SQL}, ${RESOURCE_AGENT_NAME_SQL} != '')
)`;

interface AgentScopeSqlParams {
	serviceName: string;
	agentName?: string | null;
	environment?: string | null;
	clusterId?: string | null;
	table: string;
	timePredicate: string;
	escape: (value: string) => string;
}

function deploymentSqlPredicate(params: AgentScopeSqlParams): string {
	const parts = [`ServiceName = '${params.escape(params.serviceName)}'`];
	if (params.environment !== undefined) {
		parts.push(deploymentEnvironmentSqlPredicate(params.environment, params.escape));
	}
	if (params.clusterId !== undefined) {
		parts.push(`${CLUSTER_ID_SQL} = '${params.escape(params.clusterId || "default")}'`);
	}
	return parts.length === 1 ? parts[0] : `(${parts.join(" AND ")})`;
}

/**
 * `SELECT TraceId ...` subquery listing the traces that belong to one named
 * agent of a deployment (see TRACE_AGENT_NAMES_SQL). Returns "" without an
 * agent name. Used to scope spans and the logs correlated with those traces.
 */
export function agentTraceIdsSql(params: AgentScopeSqlParams): string {
	const name = canonicalAgentName(params.agentName);
	if (!name) return "";
	return `SELECT TraceId FROM ${params.table}
		WHERE ${deploymentSqlPredicate(params)}
			AND ${params.timePredicate}
			AND (${SPAN_AGENT_NAME_SQL} != '' OR ${RESOURCE_AGENT_NAME_SQL} != '')
		GROUP BY TraceId
		HAVING has(${TRACE_AGENT_NAMES_SQL}, '${params.escape(name)}')`;
}

/**
 * ClickHouse predicate scoping spans to one agent deployment.
 *
 * Always scopes by service, and by environment / cluster when given. Without
 * an agent name that is the whole scope. With one, a span belongs to the
 * agent when its trace belongs to the agent (see TRACE_AGENT_NAMES_SQL). The
 * trace-level match matters because only the agent span itself carries
 * `gen_ai.agent.name`; its child LLM and tool spans do not. A trace that runs
 * several named agents counts toward each of them.
 *
 * `timePredicate` bounds the TraceId subquery so it never scans the whole
 * table. It must be a time window only: callers that filter the outer query
 * by something else (a version hash) must not pass it here, or the span that
 * names the agent can be filtered out of its own trace.
 */
export function agentScopeSqlPredicate(params: AgentScopeSqlParams): string {
	const deployment = deploymentSqlPredicate(params);
	const traces = agentTraceIdsSql(params);
	if (!traces) return deployment;
	return `(${deployment} AND TraceId IN (
		${traces}
	))`;
}
