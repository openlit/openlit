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
	// Service-level rows (no agent name) keep the original formula so their
	// keys, URLs and version history are unchanged. Only services split into
	// several named agents get the extra `|agentName` component.
	const name = (agentName || "").trim();
	const identity = name
		? `${cluster}|${env}|${serviceName}|${name}`
		: `${cluster}|${env}|${serviceName}`;
	return createHash("sha1").update(identity).digest("hex").slice(0, 16);
}

/**
 * Per-span agent name: span attribute first (set on agent / invoke_agent
 * spans by agent frameworks), then the resource attribute (set once per
 * process). Empty when neither is present.
 */
export const AGENT_NAME_SQL = `coalesce(
	nullIf(SpanAttributes['gen_ai.agent.name'], ''),
	nullIf(ResourceAttributes['gen_ai.agent.name'], ''),
	''
)`;

/**
 * ClickHouse predicate scoping spans to one agent.
 *
 * Without an agent name this is the historical `ServiceName = '...'` scope.
 * With one, a span belongs to the agent when its process declares the name as
 * a resource attribute, or when its trace contains a span carrying the name.
 * The trace-level match matters because only the agent span itself carries
 * `gen_ai.agent.name`; its child LLM and tool spans do not. A trace that runs
 * several named agents counts toward each of them.
 *
 * `timePredicate` bounds the TraceId subquery so it never scans the whole
 * table; callers pass the same window they use on the outer query.
 */
export function agentScopeSqlPredicate(params: {
	serviceName: string;
	agentName?: string | null;
	table: string;
	timePredicate: string;
	escape: (value: string) => string;
}): string {
	const service = `ServiceName = '${params.escape(params.serviceName)}'`;
	const name = (params.agentName || "").trim();
	if (!name) return service;
	const n = params.escape(name);
	return `(${service} AND (
		ResourceAttributes['gen_ai.agent.name'] = '${n}'
		OR TraceId IN (
			SELECT TraceId FROM ${params.table}
			WHERE ${service}
				AND ${params.timePredicate}
				AND SpanAttributes['gen_ai.agent.name'] = '${n}'
		)
	))`;
}
