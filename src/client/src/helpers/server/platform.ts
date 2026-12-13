import { ValueOf } from "../../types/util";
import { MetricParams } from "@/lib/platform/common";
import {
	addMilliseconds,
	differenceInDays,
	differenceInMilliseconds,
	differenceInYears,
} from "date-fns";
import {
	getTraceMappingKeyFullPath,
	getTraceMappingKeyFullPaths,
} from "../server/trace";
import { FilterWhereConditionType } from "@/types/platform";
import { buildVersionWhereClause } from "@/lib/platform/agents/version-where";
import {
	agentScopeSqlPredicate,
	agentTraceIdsSql,
} from "@/lib/platform/agents/agent-key";
import { parseGenerationHealthChips } from "@/lib/platform/generation-health/classify";
import { generationHealthWhereSql } from "@/lib/platform/generation-health/sql";
import { hasAgentLoopFilter } from "@/lib/platform/agent-loop/classify";
import { agentLoopWhereSql } from "@/lib/platform/agent-loop/sql";
import { escapeClickHouseString } from "@/lib/clickhouse-escape";
import {
	SPAN_SEARCH_ATTRIBUTES,
	SPAN_SEARCH_EVENT_ATTRIBUTES,
	SPAN_SEARCH_JSON_ATTRIBUTES,
	SPAN_SEARCH_MAX_DAYS,
	SPAN_SEARCH_MAX_TERMS,
	SPAN_SEARCH_MAX_LENGTH,
} from "@/constants/traces";
import getMessage from "@/constants/messages";

/** Quote a request-supplied value as a ClickHouse string literal. */
function sqlString(value: unknown) {
	return `'${escapeClickHouseString(String(value))}'`;
}

/**
 * Exclude coding-agent / openlit-cli hook telemetry from LLM / request
 * dashboards. Those spans belong on the Coding Agents dashboard only.
 *
 * Matches the materializer barriers: coding_agent.* attrs, distro name,
 * and coding_agent.* span names.
 */
export const EXCLUDE_CODING_AGENT_WHERE = [
	"empty(SpanAttributes['coding_agent.client'])",
	"empty(ResourceAttributes['coding_agent.client'])",
	"empty(SpanAttributes['coding_agent.session.id'])",
	"empty(ResourceAttributes['coding_agent.session.id'])",
	"(empty(ResourceAttributes['telemetry.distro.name']) OR ResourceAttributes['telemetry.distro.name'] != 'openlit-cli')",
	"NOT startsWith(SpanName, 'coding_agent.')",
].join(" AND ");

/**
 * How a term can be spelled inside serialised messages: as typed, as
 * `JSON.stringify` writes it, and as Python's default `json.dumps` writes it,
 * which also turns non-ASCII into `\uXXXX` (UTF-16 units, so surrogate pairs).
 */
function spanSearchJsonForms(text: string): string[] {
	const json = JSON.stringify(text).slice(1, -1);
	const ascii = json.replace(
		/[\u0080-\uffff]/g,
		(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`
	);
	return Array.from(new Set([text, json, ascii]));
}

export const validateMetricsRequestType = {
	// Request
	REQUEST_PER_TIME: "REQUEST_PER_TIME",
	TOTAL_REQUESTS: "TOTAL_REQUESTS",
	AVERAGE_REQUEST_DURATION: "AVERAGE_REQUEST_DURATION",
	GET_ALL: "GET_ALL",

	// LLM
	// Cost
	TOTAL_COST: "TOTAL_COST",
	AVERAGE_REQUEST_COST: "AVERAGE_REQUEST_COST",
	COST_BY_APPLICATION: "COST_BY_APPLICATION",
	COST_BY_ENVIRONMENT: "COST_BY_ENVIRONMENT",
	COST_BY_PROVIDER: "COST_BY_PROVIDER",
	COST_BY_MODEL: "COST_BY_MODEL",
	COST_PER_TIME: "COST_PER_TIME",
	COST_SUMMARY: "COST_SUMMARY",
	OPENGROUND_COST_ANALYTICS: "OPENGROUND_COST_ANALYTICS",
	// Model
	TOP_MODELS: "TOP_MODELS",
	MODEL_PER_TIME: "MODEL_PER_TIME",
	// Category
	GENERATION_BY_CATEGORY: "GENERATION_BY_CATEGORY",
	// Token
	AVERAGE_REQUEST_TOKEN: "AVERAGE_REQUEST_TOKEN",
	TOKENS_PER_TIME: "TOKENS_PER_TIME",
	// Endpoint
	GENERATION_BY_ENDPOINT: "GENERATION_BY_ENDPOINT",

	// GPU
	// memory
	AVERAGE_MEMORY_USAGE: "AVERAGE_MEMORY_USAGE",
	MEMORY_PER_TIME: "MEMORY_PER_TIME",
	// temperature
	AVERAGE_TEMPERATURE: "AVERAGE_TEMPERATURE",
	TEMPERATURE_PER_TIME: "TEMPERATURE_PER_TIME",
	// power
	AVERAGE_POWER_DRAW: "AVERAGE_POWER_DRAW",
	POWER_PER_TIME: "POWER_PER_TIME",
	// fanspeed
	FANSPEED_PER_TIME: "FANSPEED_PER_TIME",
	// utilization
	AVERAGE_UTILIZATION: "AVERAGE_UTILIZATION",
	UTILIZATION_PER_TIME: "UTILIZATION_PER_TIME",

	// Vectordb
	GENERATION_BY_OPERATION: "GENERATION_BY_OPERATION",
	// system
	GENERATION_BY_SYSTEM: "GENERATION_BY_SYSTEM",
	// environment
	GENERATION_BY_ENVIRONMENT: "GENERATION_BY_ENVIRONMENT",
	// application
	GENERATION_BY_APPLICATION: "GENERATION_BY_APPLICATION",
	// evaluation
	GET_TOTAL_EVALUATION_DETECTED: "GET_TOTAL_EVALUATION_DETECTED",
	GET_EVALUATION_ANALYTICS: "GET_EVALUATION_ANALYTICS",
	GENERATION_HEALTH: "GENERATION_HEALTH",
	AGENT_LOOP: "AGENT_LOOP",
};

// Accepts the shapes the UI and API send (ISO 8601, "YYYY-MM-DD HH:mm:ss",
// date only) and nothing that could close a SQL string literal.
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

export function isSafeTimestamp(value: unknown): value is string {
	return (
		typeof value === "string" &&
		TIMESTAMP_PATTERN.test(value.trim()) &&
		!Number.isNaN(Date.parse(value.trim().replace(" ", "T")))
	);
}

function boundedInteger(value: unknown, fallback: number, max: number): number {
	const n = Math.floor(Number(value));
	return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback;
}

/**
 * Normalise request values that query builders interpolate into SQL. Query
 * builders still escape, but every metrics route goes through this
 * validator, so a malformed value is rejected before any SQL is built.
 */
export function sanitizeMetricsParams(params: Record<string, any>): string | null {
	if (params.timeLimit !== undefined && params.timeLimit !== null) {
		if (typeof params.timeLimit !== "object") return "Invalid time range!";
		const normalise = (value: unknown): string | undefined | null => {
			if (value === undefined || value === null || value === "") return undefined;
			if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
			return isSafeTimestamp(value) ? value.trim() : null;
		};
		const start = normalise(params.timeLimit.start);
		const end = normalise(params.timeLimit.end);
		if (start === null || end === null) return "Invalid time range!";
		params.timeLimit = {
			...params.timeLimit,
			...(start ? { start } : {}),
			...(end ? { end } : {}),
		};
	}
	if (typeof params.selectedConfig?.search === "string") {
		params.selectedConfig.search = params.selectedConfig.search
			.trim()
			.slice(0, SPAN_SEARCH_MAX_LENGTH);
	}
	if ("limit" in params && params.limit !== undefined) params.limit = boundedInteger(params.limit, 10, 10_000);
	if ("offset" in params && params.offset !== undefined) params.offset = boundedInteger(params.offset, 0, 10_000_000);
	if ("top" in params && params.top !== undefined) params.top = boundedInteger(params.top, 5, 1_000);
	return null;
}

export const validateMetricsRequest = (
	params: Record<string, any>,
	type: ValueOf<typeof validateMetricsRequestType>
): { success: boolean; err?: string } => {
	const invalid = sanitizeMetricsParams(params);
	if (invalid) return { success: false, err: invalid };
	switch (type) {
		// Request
		case validateMetricsRequestType.REQUEST_PER_TIME:
		case validateMetricsRequestType.GET_ALL:

		// Cost
		case validateMetricsRequestType.TOTAL_COST:
		case validateMetricsRequestType.AVERAGE_REQUEST_COST:
		case validateMetricsRequestType.COST_BY_APPLICATION:
		case validateMetricsRequestType.COST_BY_ENVIRONMENT:
		case validateMetricsRequestType.COST_BY_PROVIDER:
		case validateMetricsRequestType.COST_BY_MODEL:
		case validateMetricsRequestType.COST_PER_TIME:
		case validateMetricsRequestType.COST_SUMMARY:
		case validateMetricsRequestType.OPENGROUND_COST_ANALYTICS:

		// Models
		case validateMetricsRequestType.MODEL_PER_TIME:
		// Category
		case validateMetricsRequestType.GENERATION_BY_CATEGORY:
		// Token
		case validateMetricsRequestType.TOKENS_PER_TIME:
		// Endpoint
		case validateMetricsRequestType.GENERATION_BY_ENDPOINT:

		// GPU
		// memory
		case validateMetricsRequestType.AVERAGE_MEMORY_USAGE:
		case validateMetricsRequestType.MEMORY_PER_TIME:
		// temperature
		case validateMetricsRequestType.AVERAGE_TEMPERATURE:
		case validateMetricsRequestType.TEMPERATURE_PER_TIME:
		// Power
		case validateMetricsRequestType.AVERAGE_POWER_DRAW:
		case validateMetricsRequestType.POWER_PER_TIME:
		// Fan speed
		case validateMetricsRequestType.FANSPEED_PER_TIME:

		// Vectordb
		case validateMetricsRequestType.GENERATION_BY_OPERATION:
		case validateMetricsRequestType.GENERATION_BY_SYSTEM:
		case validateMetricsRequestType.GENERATION_BY_ENVIRONMENT:
		case validateMetricsRequestType.GENERATION_BY_APPLICATION:

		// Evaluation
		case validateMetricsRequestType.GET_TOTAL_EVALUATION_DETECTED:
		case validateMetricsRequestType.GET_EVALUATION_ANALYTICS:
		case validateMetricsRequestType.GENERATION_HEALTH:
		case validateMetricsRequestType.AGENT_LOOP:
			if (!params.timeLimit?.start || !params.timeLimit?.end) {
				return {
					success: false,
					err: "Start date or End date missing!",
				};
			}
			break;
		// Model
		case validateMetricsRequestType.TOP_MODELS:
			if (!params.timeLimit?.start || !params.timeLimit?.end) {
				return {
					success: false,
					err: "Start date or End date missing!",
				};
			}
			if (!params.top) {
				return {
					success: false,
					err: "Number of top models missing!",
				};
			}
			break;
		// Token
		case validateMetricsRequestType.AVERAGE_REQUEST_TOKEN:
			if (!params.timeLimit?.start || !params.timeLimit?.end) {
				return {
					success: false,
					err: "Start date or End date missing!",
				};
			}
			if (!params.type) {
				return {
					success: false,
					err: "Type of token for the request is missing!",
				};
			}
			break;

		// Requests
		case validateMetricsRequestType.AVERAGE_REQUEST_DURATION:
		case validateMetricsRequestType.TOTAL_REQUESTS:
			if (!params.timeLimit?.start || !params.timeLimit?.end) {
				return {
					success: false,
					err: "Start date or End date missing!",
				};
			}
			if (!params.operationType) {
				return {
					success: false,
					err: "Operation type for the request is missing!",
				};
			}
			break;
		default:
			break;
	}

	return { success: true };
};

/** Time predicate shared by span filters and the trace-summary page scan. */
export function getTimeRangeWhereCondition(filter: {
	timeLimit?: { start?: unknown; end?: unknown };
}): string {
	const { start, end } = filter.timeLimit || {};
	if (start && end) {
		return `Timestamp >= parseDateTimeBestEffort(${sqlString(start)}) AND Timestamp <= parseDateTimeBestEffort(${sqlString(end)})`;
	}
	return "";
}

/** Traces table the named-agent subquery reads (as the agent-loop filter does). */
const AGENT_SCOPE_TRACES_TABLE = "otel_traces";

/**
 * Named-agent scope locked by the agent detail page, as parameters for the
 * agent membership SQL. Null unless an agent name is locked together with
 * exactly one service.
 *
 * The TraceId lookup reaches back an hour before the window start, so a
 * child span inside the window still finds the agent span that opened its
 * trace just before the window.
 */
function agentScopeSqlParams(filter: {
	timeLimit?: { start?: unknown; end?: unknown };
	selectedConfig?: { serviceNames?: unknown; agentScope?: unknown };
}) {
	const scope = filter.selectedConfig?.agentScope as
		| { agentName?: unknown; environment?: unknown; clusterId?: unknown }
		| undefined;
	const agentName = typeof scope?.agentName === "string" ? scope.agentName.trim() : "";
	const serviceNames = Array.isArray(filter.selectedConfig?.serviceNames)
		? (filter.selectedConfig?.serviceNames as unknown[]).filter(
				(name): name is string => typeof name === "string" && name.length > 0
			)
		: [];
	if (!agentName || serviceNames.length !== 1) return null;
	const { start, end } = filter.timeLimit || {};
	const timePredicate =
		start && end
			? `Timestamp >= parseDateTimeBestEffort(${sqlString(start)}) - INTERVAL 1 HOUR AND Timestamp <= parseDateTimeBestEffort(${sqlString(end)})`
			: "Timestamp >= now() - INTERVAL 1 DAY";
	return {
		serviceName: serviceNames[0],
		agentName,
		environment: typeof scope?.environment === "string" ? scope.environment : undefined,
		clusterId: typeof scope?.clusterId === "string" ? scope.clusterId : undefined,
		table: AGENT_SCOPE_TRACES_TABLE,
		timePredicate,
		escape: escapeClickHouseString,
	};
}

/** Span predicate for the locked named agent, or "" when none is locked. */
export function agentScopeSpanWhere(filter: Parameters<typeof agentScopeSqlParams>[0]): string {
	const params = agentScopeSqlParams(filter);
	return params ? agentScopeSqlPredicate(params) : "";
}

/**
 * `SELECT TraceId ...` subquery of the locked named agent's traces, or ""
 * when none is locked. Scopes rows that only carry a TraceId (logs).
 */
export function agentScopeTraceIdsSql(filter: Parameters<typeof agentScopeSqlParams>[0]): string {
	const params = agentScopeSqlParams(filter);
	return params ? agentTraceIdsSql(params) : "";
}

export const getFilterWhereCondition = (
	filter: FilterWhereConditionType,
	filterSelectedConfig?: boolean
) => {
	const whereArray: string[] = [];
	try {
		const timeWhere = getTimeRangeWhereCondition(filter);
		if (timeWhere) whereArray.push(timeWhere);

		if (filterSelectedConfig && filter.selectedConfig) {
			if (filter.selectedConfig.models?.length) {
				whereArray.push(
					`SpanAttributes['${getTraceMappingKeyFullPath(
						"model"
					)}'] IN (${filter.selectedConfig.models
						.map(sqlString)
						.join(", ")})`
				);
			}

			if (filter.selectedConfig.providers?.length) {
				// Mirror of the provider DISTINCT fold in
				// lib/platform/request/index.ts: the dropdown shows
				// values from gen_ai.provider.name (+ gen_ai.system
				// fallback) + db.system + coding_agent.client, so the
				// WHERE check must match across the same attributes —
				// otherwise unticking e.g. "cursor" would have no
				// effect on the rendered rows.
				const providerList = filter.selectedConfig.providers
					.map(sqlString)
					.join(", ");
				const providerClauses = [
					...(getTraceMappingKeyFullPaths("provider") as string[]),
					getTraceMappingKeyFullPath("system") as string,
					"coding_agent.client",
				].map(
					(path) => `SpanAttributes['${path}'] IN (${providerList})`
				);
				whereArray.push(`(${providerClauses.join(" OR ")})`);
			}

			if (filter.selectedConfig.traceTypes?.length) {
				whereArray.push(
					`SpanAttributes['${getTraceMappingKeyFullPath(
						"type"
					)}'] IN (${filter.selectedConfig.traceTypes
						.map(sqlString)
						.join(", ")})`
				);
			}

			if (
				filter.selectedConfig.maxCost &&
				Number.isFinite(Number(filter.selectedConfig.maxCost))
			) {
				whereArray.push(
					`toFloat64OrZero(SpanAttributes['${getTraceMappingKeyFullPath(
						"cost"
					)}']) BETWEEN 0 AND ${Number(filter.selectedConfig.maxCost).toFixed(10)}`
				);
			}

			if (filter.selectedConfig.applicationNames?.length) {
				whereArray.push(
					`ResourceAttributes['${getTraceMappingKeyFullPath(
						"applicationName"
					)}'] IN (${filter.selectedConfig.applicationNames
						.map(sqlString)
						.join(", ")})`
				);
			}

			if (filter.selectedConfig.serviceNames?.length) {
				whereArray.push(
					`ServiceName IN (${filter.selectedConfig.serviceNames
						.map((serviceName: string) => `'${escapeClickHouseString(serviceName)}'`)
						.join(", ")})`
				);
			}

			// UI ComboDropdown persists the selection as `services`
			// (see traces-filter.tsx / URL `services=`). `serviceNames`
			// is the agent-detail scope lock. Honor both so a Services
			// filter on Traces/Exceptions actually reaches ClickHouse —
			// especially important on Exceptions where failed LLM spans
			// often lack gen_ai.provider.name and ServiceName is the
			// only useful discriminator.
			if (filter.selectedConfig.services?.length) {
				whereArray.push(
					`ServiceName IN (${filter.selectedConfig.services
						.map((serviceName: string) => `'${escapeClickHouseString(serviceName)}'`)
						.join(", ")})`
				);
			}

			if (filter.selectedConfig.spanNames?.length) {
				whereArray.push(
					`SpanName IN (${filter.selectedConfig.spanNames
						.map((spanName) => `'${escapeClickHouseString(String(spanName))}'`)
						.join(", ")})`
				);
			}

			if (filter.selectedConfig.environments?.length) {
				// Playground / agent `envs` filter uses OTel
				// `deployment.environment` (and legacy `gen_ai.environment`).
				// API-key tenant env is stamped separately as
				// `organisation.environment.name` and must not replace this.
				const envList = filter.selectedConfig.environments
					.map((environment: string) =>
						`'${escapeClickHouseString(environment)}'`
					)
					.join(", ");
				whereArray.push(
					`(ResourceAttributes['deployment.environment'] IN (${envList}) OR SpanAttributes['gen_ai.environment'] IN (${envList}))`
				);
			}

			const generationHealth = parseGenerationHealthChips(
				filter.selectedConfig.generationHealth
			);
			if (generationHealth.length) {
				const healthClause = generationHealthWhereSql(generationHealth);
				if (healthClause) whereArray.push(healthClause);
			}

			if (hasAgentLoopFilter(filter.selectedConfig.agentLoop)) {
				const loopBase = {
					...filter,
					selectedConfig: {
						...filter.selectedConfig,
						agentLoop: undefined,
						generationHealth: undefined,
					},
				};
				const baseWhere = getFilterWhereCondition(loopBase, true);
				if (baseWhere) {
					whereArray.push(agentLoopWhereSql("otel_traces", baseWhere));
				}
			}

			if (filter.selectedConfig.customFilters?.length) {
				filter.selectedConfig.customFilters.forEach(({ attributeType, key, value }) => {
					if (key && value) {
						const safeValue = escapeClickHouseString(value);
						if (attributeType === "SpanAttributes") {
							const safeKey = escapeClickHouseString(key);
							whereArray.push(`SpanAttributes['${safeKey}'] = '${safeValue}'`);
						} else if (attributeType === "ResourceAttributes") {
							const safeKey = escapeClickHouseString(key);
							whereArray.push(`ResourceAttributes['${safeKey}'] = '${safeValue}'`);
						} else if (attributeType === "Field") {
							// Direct column — key must be an identifier, strip anything non-alphanumeric/underscore
							const safeKey = key.replace(/[^A-Za-z0-9_.]/g, "");
							if (safeKey) {
								whereArray.push(`${safeKey} = '${safeValue}'`);
							}
						}
					}
				});
			}

			// Agent version scope: when the agent detail page is active,
			// `AgentScopeProvider` locks `versionFilter` on the filter store.
			// Hybrid match: `openlit.agent.version_hash` attribute when
			// stamped, falling back to the version's first_seen/last_seen
			// window for historical spans.
			if (filter.selectedConfig.versionFilter) {
				const versionClause = buildVersionWhereClause(
					filter.selectedConfig.versionFilter
				);
				if (versionClause) whereArray.push(versionClause);
			}

			// Named-agent scope: a service split into several agents keeps
			// only the spans of this agent's traces (environment and
			// cluster included).
			const agentScopeClause = agentScopeSpanWhere(filter);
			if (agentScopeClause) whereArray.push(agentScopeClause);
		}

		if (filter.notOrEmpty && filter.notOrEmpty?.length > 0) {
			const whereOrArray: string[] = [];
			filter.notOrEmpty.map(({ key }: { key: string }) => {
				whereOrArray.push(`notEmpty(${key})`);
			});

			whereArray.push(`( ${whereOrArray.join(" OR ")} )`);
		}

		if (filter.notEmpty && filter.notEmpty?.length > 0) {
			filter.notEmpty.map(({ key }: { key: string }) => {
				whereArray.push(`notEmpty(${key})`);
			});
		}

		const {
			statusCode = ["STATUS_CODE_OK", "STATUS_CODE_UNSET", "Ok", "Unset"],
		} = filter;
		whereArray.push(
			`StatusCode IN (${statusCode.map(sqlString).join(", ")})`
		);

		if (filter.operationType) {
			if (filter.operationType === "vectordb") {
				whereArray.push(
					`SpanAttributes['${getTraceMappingKeyFullPath("type")}'] = 'vectordb'`
				);
			} else {
				whereArray.push(
					`SpanAttributes['${getTraceMappingKeyFullPath(
						"type"
					)}'] != 'vectordb'`
				);
				// LLM / request dashboards must not mix in coding-agent
				// hook telemetry (separate Coding Agents dashboard).
				whereArray.push(EXCLUDE_CODING_AGENT_WHERE);
			}
		}
	} catch {}
	return whereArray.join(" AND ");
};

/**
 * Filter for span list and count queries, the only ones that scan content.
 * Summary, health and loop queries use `getFilterWhereCondition` and skip it.
 * The term is inlined because `connectorDataCollector` drops `query_params`.
 */
export function getSpanListWhereCondition(params: MetricParams): {
	where: string;
	err?: string;
} {
	const where = getFilterWhereCondition(params, true);
	const search = params.selectedConfig?.search;
	const text = typeof search === "string" ? search.trim() : "";
	if (!text) return { where };

	const { start, end } = params.timeLimit;
	if (differenceInDays(new Date(end), new Date(start)) > SPAN_SEARCH_MAX_DAYS) {
		return {
			where,
			err: getMessage().OBSERVABILITY_SPAN_SEARCH_RANGE_TOO_WIDE(SPAN_SEARCH_MAX_DAYS),
		};
	}

	const terms = spanSearchTerms(text);
	if (!terms.length) return { where };
	const searchClause = terms.map(spanSearchTermClause).join(" AND ");
	return {
		where: [where, `(${searchClause})`].filter(Boolean).join(" AND "),
	};
}

/**
 * Splits a search into terms that must all match, so "ships tomorrow" also
 * finds "ships *tomorrow*". A double-quoted phrase stays one term. A term that
 * escapes to nothing is dropped, since an empty needle matches every row.
 */
function spanSearchTerms(text: string): string[] {
	const terms = Array.from(
		text.matchAll(/"([^"]+)"|(\S+)/g),
		(match) => (match[1] ?? match[2]).trim()
	).filter((term) => escapeClickHouseString(term));
	return Array.from(new Set(terms)).slice(0, SPAN_SEARCH_MAX_TERMS);
}

/** One term, matched case-insensitively against any searched field. */
function spanSearchTermClause(text: string): string {
	const term = escapeClickHouseString(text);
	const matches = (column: string, needle = term) =>
		`positionCaseInsensitiveUTF8(${column}, '${needle}') > 0`;
	const eventMatch = SPAN_SEARCH_EVENT_ATTRIBUTES.map((key) =>
		matches(`attrs['${key}']`)
	).join(" OR ");
	const jsonNeedles = spanSearchJsonForms(text).map(escapeClickHouseString);
	return `(${[
		...SPAN_SEARCH_JSON_ATTRIBUTES.flatMap((key) =>
			jsonNeedles.map((needle) => matches(`SpanAttributes['${key}']`, needle))
		),
		...SPAN_SEARCH_ATTRIBUTES.map((key) => matches(`SpanAttributes['${key}']`)),
		matches("StatusMessage"),
		`arrayExists(attrs -> ${eventMatch}, \`Events.Attributes\`)`,
	].join(" OR ")})`;
}

export const getFilterPreviousParams = (filter: MetricParams) => {
	try {
		const previousParams: MetricParams = JSON.parse(JSON.stringify(filter));
		const { start, end, type } = filter.timeLimit || {};
		switch (type) {
			// The browser builds every window, in its own timezone, so the server
			// shifts by the exact duration: the previous window then ends where the
			// current one starts and has the same length, across DST changes too.
			case "24H":
			case "7D":
			case "1M":
			case "3M":
			case "CUSTOM":
				const durationMs = differenceInMilliseconds(
					end as Date,
					start as Date
				);
				previousParams.timeLimit.start = addMilliseconds(
					start as Date,
					-durationMs
				).toISOString();
				previousParams.timeLimit.end = addMilliseconds(
					end as Date,
					-durationMs
				).toISOString();
				break;
			default:
		}

		return previousParams;
	} catch {
		return filter;
	}
};

export const getFilterWhereConditionForGPU = (
	filter: FilterWhereConditionType
) => {
	const whereArray: string[] = [];
	try {
		const { start, end } = filter.timeLimit || {};
		if (start && end) {
			whereArray.push(
				`TimeUnix >= parseDateTimeBestEffort(${sqlString(start)}) AND TimeUnix <= parseDateTimeBestEffort(${sqlString(end)})`
			);
		}
	} catch {}
	return whereArray.join(" AND ");
};

export const dateTruncGroupingLogic = (end: Date, start: Date) => {
	let dateTrunc = "day";
	if (differenceInYears(end as Date, start as Date) >= 1) {
		dateTrunc = "month";
	} else if (differenceInDays(end as Date, start as Date) <= 1) {
		dateTrunc = "hour";
	}

	return dateTrunc;
};
