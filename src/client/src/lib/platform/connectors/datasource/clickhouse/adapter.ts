/**
 * ClickHouse reference DataSourceAdapter (CE).
 *
 * This is the default/reference implementation of the pluggable telemetry
 * contract. It reads OpenLIT's own `otel_traces|logs|metrics` tables via the
 * existing `dataCollector` choke point and the already-tested query builders,
 * normalizing results into the vendor-agnostic contract shapes. External
 * vendor adapters (EE) implement the same contract against their APIs.
 *
 * It advertises the full ClickHouse capability set (trace tree, span events,
 * server-side aggregation, span mutation, distinct values, cross-trace coding
 * sessions, raw queries), so surfaces never degrade on the native path.
 */

import { dataCollector } from "@/lib/platform/common";
import {
	queryConnectorTraces,
	resolveTracesTableRef,
} from "./direct-read";
import {
	getRequests,
	getAttributeKeys,
} from "@/lib/platform/request";
import {
	getLogs,
	getLogByRowId,
	getMetrics,
	getMetricsConfig,
	getMetricDetail,
	getLogsConfig,
	getSignalSummary,
	getLogAttributeKeys,
	getMetricAttributeKeys,
} from "@/lib/platform/observability";
import { getFilterWhereCondition } from "@/helpers/server/platform";
import {
	limitOneBySpanSql,
	spanCopyOrderSql,
} from "@/lib/platform/traces/span-copies";
import {
	aiSelectorToClickHouse,
	AI_SELECTOR_MARKERS,
} from "../ai-selector";
import type {
	AISignalValidation,
	DataFrame,
	DataSourceAdapter,
	DiscoveredService,
	HealthCheckResult,
	NormalizedLog,
	NormalizedMetricPoint,
	NormalizedSpan,
	OpenLITQuery,
	QueryTimeRange,
	ServiceRollup,
	Signal,
	SourceCapabilities,
	SourceTypeDescriptor,
	TelemetrySourceDescriptor,
} from "../types";
import { normalizeLogRow, normalizeSpanRow } from "./normalize";
import { toMetricParams } from "./query-map";

function escapeCH(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

const SAFE_CH_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ALLOWED_CH_FIELDS = new Set([
	"SpanId",
	"TraceId",
	"ParentSpanId",
	"SpanName",
	"ServiceName",
	"Duration",
	"Timestamp",
	"StatusCode",
	"StatusMessage",
	"Kind",
	"TraceType",
]);

function safeAlias(value: unknown, fallback: string): string {
	const alias = String(value || fallback);
	if (!SAFE_CH_IDENTIFIER.test(alias)) {
		throw new Error("Invalid dashboard aggregation alias");
	}
	return alias;
}

function assertLegacyReadSucceeded(result: { err?: unknown }): void {
	if (!result.err) return;
	throw result.err instanceof Error ? result.err : new Error(String(result.err));
}

/** Format a Date to a ClickHouse UTC datetime literal. */
function chDateTime(date: Date): string {
	return date.toISOString().replace("T", " ").replace("Z", "").split(".")[0];
}

function timeRangeClause(range: QueryTimeRange, column = "Timestamp"): string {
	return `${column} >= '${chDateTime(range.start)}' AND ${column} <= '${chDateTime(
		range.end
	)}'`;
}

/**
 * Partition bound for a read anchored on one span. Spans past it are silently
 * missing from the result, so it is wide on purpose, and a read that must be
 * complete, like the trace tree, does not use it.
 */
function traceWindowClause(spanTimestamp: string): string {
	const anchor = `parseDateTimeBestEffort('${escapeCH(spanTimestamp)}')`;
	return `Timestamp >= ${anchor} - INTERVAL 7 DAY AND Timestamp <= ${anchor} + INTERVAL 7 DAY`;
}

/**
 * Map attribute lookups are String-typed; Duration and arithmetic on it are
 * already numeric. `toFloat64OrZero` / `OrNull` only accept String arguments
 * in ClickHouse — wrapping `Duration / 1e9` breaks group-by aggregations.
 */
function coerceNumericExpr(expr: string): string {
	if (
		expr.startsWith("SpanAttributes[") ||
		expr.startsWith("ResourceAttributes[")
	) {
		return `toFloat64OrZero(${expr})`;
	}
	return expr;
}

const AGG_FN_MAP: Record<string, (field: string) => string> = {
	count: () => "count()",
	sum: (f) => `sum(${coerceNumericExpr(f)})`,
	avg: (f) => `avg(${coerceNumericExpr(f)})`,
	min: (f) => `min(${coerceNumericExpr(f)})`,
	max: (f) => `max(${coerceNumericExpr(f)})`,
	p50: (f) => `quantile(0.5)(${coerceNumericExpr(f)})`,
	p90: (f) => `quantile(0.9)(${coerceNumericExpr(f)})`,
	p95: (f) => `quantile(0.95)(${coerceNumericExpr(f)})`,
	p99: (f) => `quantile(0.99)(${coerceNumericExpr(f)})`,
	cardinality: (f) => `uniqExact(${f})`,
};

/** Resolve a group-by / field key to a ClickHouse expression. */
function fieldToExpr(field: string): string {
	const scoped = field.match(/^(span|resource):(.+)$/);
	if (scoped) {
		const [, scope, key] = scoped;
		return `${scope === "resource" ? "ResourceAttributes" : "SpanAttributes"}['${escapeCH(key)}']`;
	}
	if (field === "duration") return "Duration / 1000000000";
	if (field === "service.name") {
		return "ResourceAttributes['service.name']";
	}
	if (field === "deployment.environment") {
		return "ResourceAttributes['deployment.environment']";
	}
	if (
		field === "organisation.environment.name" ||
		field === "openlit.organisation.id" ||
		field === "openlit.project.id"
	) {
		return `ResourceAttributes['${escapeCH(field)}']`;
	}
	// OTel GenAI renamed gen_ai.system → gen_ai.provider.name (1.30+). Coalesce
	// so group-by / filters work for both legacy and current SDK emits.
	if (field === "gen_ai.provider.name" || field === "gen_ai.system") {
		return `nullIf(coalesce(nullIf(SpanAttributes['gen_ai.provider.name'], ''), nullIf(SpanAttributes['gen_ai.system'], '')), '')`;
	}
	if (field === "SpanName" || field === "ServiceName" || field === "Duration") {
		return field;
	}
	// Treat dotted keys as span attributes by default.
	if (field.includes(".")) {
		return `SpanAttributes['${escapeCH(field)}']`;
	}
	if (!ALLOWED_CH_FIELDS.has(field)) {
		throw new Error(`Unsupported ClickHouse field: ${field}`);
	}
	return field;
}

export class ClickHouseAdapter implements DataSourceAdapter {
	readonly type = "clickhouse";
	readonly sampleCacheKey: string;
	private readonly descriptor: TelemetrySourceDescriptor;

	constructor(descriptor: TelemetrySourceDescriptor) {
		this.descriptor = descriptor;
		this.sampleCacheKey = descriptor.id;
	}

	private get dbConfigId(): string | undefined {
		return this.descriptor.dbConfigId;
	}

	capabilities(): SourceCapabilities {
		return {
			signals: ["traces", "logs", "metrics"],
			traceTree: true,
			spanEvents: true,
			serverAggregation: true,
			spanMutation: true,
			distinctValues: true,
			crossTraceSession: true,
			rawQuery: true,
			contentSearch: true,
		};
	}

	async healthCheck(): Promise<HealthCheckResult> {
		const start = Date.now();
		const { err, data } = await dataCollector({}, "ping", this.dbConfigId);
		return {
			ok: !err && !!data,
			message: err ? String(err) : undefined,
			latencyMs: Date.now() - start,
		};
	}

	async validateAISignal(window: QueryTimeRange): Promise<AISignalValidation> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const query = `SELECT CAST(COUNT(*) AS INTEGER) AS c
			FROM ${tracesTable}
			WHERE ${timeRangeClause(window)} AND ${aiSelectorToClickHouse()}`;
		const { data, err } = await queryConnectorTraces(query, this.dbConfigId);
		const sampleCount = (data as { c?: number }[])?.[0]?.c ?? 0;
		return {
			ok: !err && sampleCount > 0,
			sampleCount,
			missingAttributes: [],
			message: err ? String(err) : undefined,
		};
	}

	// ---- Traces -----------------------------------------------------------

	async listSpans(query: OpenLITQuery): Promise<DataFrame<NormalizedSpan>> {
		const start = Date.now();
		const result = await getRequests(toMetricParams(query, this.dbConfigId));
		assertLegacyReadSucceeded(result);
		const rows = ((result.records as Record<string, unknown>[]) || []).map(
			normalizeSpanRow
		);
		return {
			fields: spanFields(),
			rows,
			meta: {
				latencyMs: Date.now() - start,
				rowsScanned: Number(result.total) || rows.length,
			},
		};
	}

	async getSpan(spanId: string): Promise<NormalizedSpan | null> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const query = `SELECT * FROM ${tracesTable}
			WHERE SpanId = '${escapeCH(spanId)}'
			LIMIT 1`;
		const result = await queryConnectorTraces(query, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const record = (result.data as unknown[])?.[0];
		return record
			? normalizeSpanRow(record as Record<string, unknown>)
			: null;
	}

	async getTraceSpans(
		traceId: string,
		spanTimestamp?: string
	): Promise<NormalizedSpan[]> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const query = `SELECT * FROM ${tracesTable}
			WHERE TraceId = '${escapeCH(traceId)}'
			${spanTimestamp ? `AND ${traceWindowClause(spanTimestamp)}` : ""}
			ORDER BY Timestamp ASC, ${spanCopyOrderSql()}
			${limitOneBySpanSql()}
			LIMIT 5000`;
		const result = await queryConnectorTraces(query, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return ((data as Record<string, unknown>[]) || []).map(normalizeSpanRow);
	}

	async getSpansBySession(
		sessionId: string,
		spanTimestamp?: string
	): Promise<NormalizedSpan[]> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const s = escapeCH(sessionId);
		const query = `SELECT * FROM ${tracesTable}
			WHERE (SpanAttributes['${AI_SELECTOR_MARKERS.codingSessionId}'] = '${s}'
				OR ResourceAttributes['coding_agent.agent.parent_id'] = '${s}'
				OR SpanAttributes['coding_agent.agent.parent_id'] = '${s}')
			${spanTimestamp ? `AND ${traceWindowClause(spanTimestamp)}` : ""}
			ORDER BY Timestamp ASC, ${spanCopyOrderSql()}
			${limitOneBySpanSql()}
			LIMIT 5000`;
		const result = await queryConnectorTraces(query, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return ((data as Record<string, unknown>[]) || []).map(normalizeSpanRow);
	}

	async aggregateSpans(query: OpenLITQuery): Promise<DataFrame> {
		const start = Date.now();
		const params = toMetricParams(query, this.dbConfigId);
		const groupExprs = (query.groupBy || []).map(
			(g, i) => `${fieldToExpr(g)} AS g${i}`
		);
		const aggExprs = (query.aggregations || [{ fn: "count" as const }]).map(
			(a, i) => {
				const fn = AGG_FN_MAP[a.fn] || AGG_FN_MAP.count;
				const field = a.field ? fieldToExpr(a.field) : "";
				return `${fn(field)} AS ${safeAlias(a.as, `agg${i}`)}`;
			}
		);
		const selects = [...groupExprs, ...aggExprs].join(", ");
		const groupBy = query.groupBy?.length
			? `GROUP BY ${query.groupBy.map((_, i) => `g${i}`).join(", ")}`
			: "";
		const where = [
			getFilterWhereCondition(params, true),
			query.aiSelector !== false ? aiSelectorToClickHouse() : "",
		]
			.filter(Boolean)
			.join(" AND ");
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const sql = `SELECT ${selects} FROM ${tracesTable}
			WHERE ${where} ${groupBy}
			${query.limit ? `LIMIT ${Number(query.limit)}` : ""}`;
		const result = await queryConnectorTraces(sql, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return {
			fields: [],
			rows: (data as Record<string, unknown>[]) || [],
			meta: { latencyMs: Date.now() - start },
		};
	}

	async spanTimeSeries(query: OpenLITQuery): Promise<DataFrame> {
		const start = Date.now();
		const summary = await getSignalSummary(
			toMetricParams(query, this.dbConfigId),
			"traces"
		);
		assertLegacyReadSucceeded(summary);
		return {
			fields: [],
			rows: (summary.buckets as Record<string, unknown>[]) || [],
			meta: { latencyMs: Date.now() - start },
		};
	}

	async distinctValues(key: string, query: OpenLITQuery): Promise<string[]> {
		if (query.signal === "logs") {
			const result = await getLogsConfig(toMetricParams(query, this.dbConfigId));
			assertLegacyReadSucceeded(result);
			const { data } = result;
			const row = (data as Record<string, unknown>[] | undefined)?.[0] || {};
			if (key === "service.name") return (row.services as string[]) || [];
			if (key === "severity") return (row.severities as string[]) || [];
			return [];
		}
		if (query.signal === "metrics") {
			const result = await getMetricsConfig(toMetricParams(query, this.dbConfigId));
			assertLegacyReadSucceeded(result);
			const { data } = result;
			const row = (data as Record<string, unknown>[] | undefined)?.[0] || {};
			if (key === "service.name") return (row.services as string[]) || [];
			if (key === "metric.name" || key === "MetricName") {
				return (row.metricNames as string[]) || [];
			}
			return [];
		}
		const expr = fieldToExpr(key);
		const where = [
			timeRangeClause(query.timeRange),
			query.aiSelector !== false ? aiSelectorToClickHouse() : "",
		]
			.filter(Boolean)
			.join(" AND ");
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const sql = `SELECT DISTINCT ${expr} AS v FROM ${tracesTable}
			WHERE ${where} AND notEmpty(toString(${expr}))
			ORDER BY v
			LIMIT 1000`;
		const result = await queryConnectorTraces(sql, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return ((data as { v?: unknown }[]) || [])
			.map((r) => String(r.v ?? ""))
			.filter(Boolean);
	}

	async attributeKeys(signal: Signal, _window: QueryTimeRange): Promise<string[]> {
		if (signal === "logs") {
			const r = await getLogAttributeKeys(
				paramsForWindow(_window, this.dbConfigId)
			);
			return dedupeKeys(r);
		}
		if (signal === "metrics") {
			const r = await getMetricAttributeKeys(
				paramsForWindow(_window, this.dbConfigId)
			);
			return dedupeKeys(r);
		}
		const r = await getAttributeKeys(paramsForWindow(_window, this.dbConfigId));
		return [
			...(r.spanAttributeKeys || []),
			...(r.resourceAttributeKeys || []),
		];
	}

	// ---- Logs -------------------------------------------------------------

	async listLogs(query: OpenLITQuery): Promise<DataFrame<NormalizedLog>> {
		const start = Date.now();
		const result = await getLogs(toMetricParams(query, this.dbConfigId));
		assertLegacyReadSucceeded(result);
		const rows = ((result.records as Record<string, unknown>[]) || []).map(
			normalizeLogRow
		);
		return {
			fields: [],
			rows,
			meta: { latencyMs: Date.now() - start, rowsScanned: Number(result.total) || rows.length },
		};
	}

	async getLog(logId: string): Promise<NormalizedLog | null> {
		const result = await getLogByRowId(logId, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { record } = result;
		return record ? normalizeLogRow(record as Record<string, unknown>) : null;
	}

	async logTimeSeries(query: OpenLITQuery): Promise<DataFrame> {
		const start = Date.now();
		const summary = await getSignalSummary(
			toMetricParams(query, this.dbConfigId),
			"logs"
		);
		assertLegacyReadSucceeded(summary);
		return {
			fields: [],
			rows: (summary.buckets as Record<string, unknown>[]) || [],
			meta: { latencyMs: Date.now() - start },
		};
	}

	// ---- Metrics ----------------------------------------------------------

	async listMetricSeries(
		query: OpenLITQuery
	): Promise<DataFrame<NormalizedMetricPoint>> {
		const start = Date.now();
		const result = await getMetrics(toMetricParams(query, this.dbConfigId));
		assertLegacyReadSucceeded(result);
		const records =
			(result as { records?: Record<string, unknown>[] }).records ||
			((result as { data?: Record<string, unknown>[] }).data as
				| Record<string, unknown>[]
				| undefined) ||
			[];
		const rows = records.map((row) => ({
			metricName: String(row.metricName || ""),
			description: row.metricDescription ? String(row.metricDescription) : undefined,
			unit: row.metricUnit ? String(row.metricUnit) : undefined,
			serviceName: row.serviceName ? String(row.serviceName) : undefined,
			timestamp: String(row.lastSeen || ""),
			value: Number(row.latestValue || 0),
			attributes: {},
			resourceAttributes: {},
		}));
		return {
			fields: [],
			rows,
			meta: {
				latencyMs: Date.now() - start,
				rowsScanned: Number((result as { total?: unknown }).total) || rows.length,
			},
		};
	}

	async metricTimeSeries(
		query: OpenLITQuery
	): Promise<DataFrame<NormalizedMetricPoint>> {
		const metricFilter = (query.filters || []).find(
			(filter) => filter.target === "spanName"
		);
		const metricName = Array.isArray(metricFilter?.value)
			? metricFilter?.value[0]
			: metricFilter?.value;
		if (metricName) {
			const serviceFilter = (query.filters || []).find(
				(filter) => filter.target === "attribute" && filter.key === "service.name"
			);
			const serviceName = Array.isArray(serviceFilter?.value)
				? serviceFilter?.value[0]
				: serviceFilter?.value;
			const detail = await getMetricDetail(
				String(metricName),
				undefined,
				serviceName ? String(serviceName) : undefined,
				toMetricParams(query, this.dbConfigId)
			);
			assertLegacyReadSucceeded(detail);
			const rows = ((detail.series || []) as Array<Record<string, unknown>>).map(
				(row) => ({
					metricName: String(metricName),
					serviceName: serviceName ? String(serviceName) : undefined,
					timestamp: String(row.request_time || ""),
					value: Number(row.value || 0),
					attributes: {},
					resourceAttributes: {},
				})
			);
			return { fields: [], rows };
		}
		const summary = await getSignalSummary(
			toMetricParams(query, this.dbConfigId),
			"metrics"
		);
		assertLegacyReadSucceeded(summary);
		return {
			fields: [],
			rows: summary.buckets as unknown as NormalizedMetricPoint[],
		};
	}

	async metricNames(window: QueryTimeRange): Promise<string[]> {
		const result = await getMetricsConfig(
			paramsForWindow(window, this.dbConfigId)
		);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		const cfg = (data as { metricNames?: string[] }[])?.[0];
		return cfg?.metricNames || [];
	}

	// ---- Discovery --------------------------------------------------------

	async discoverServices(window: QueryTimeRange): Promise<DiscoveredService[]> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const sql = `SELECT
				ServiceName AS serviceName,
				any(ResourceAttributes['deployment.environment']) AS environment,
				any(ResourceAttributes['k8s.cluster.name']) AS clusterId,
				any(ResourceAttributes['telemetry.sdk.name']) AS sdkName,
				any(ResourceAttributes['telemetry.sdk.language']) AS sdkLanguage,
				any(ResourceAttributes['telemetry.sdk.version']) AS sdkVersion,
				min(Timestamp) AS firstSeen,
				max(Timestamp) AS lastSeen
			FROM ${tracesTable}
			WHERE ${timeRangeClause(window)} AND ${aiSelectorToClickHouse()}
			GROUP BY ServiceName`;
		const result = await queryConnectorTraces(sql, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return ((data as Record<string, unknown>[]) || []).map((r) => ({
			serviceName: String(r.serviceName ?? ""),
			environment: String(r.environment ?? ""),
			clusterId: String(r.clusterId ?? ""),
			sdkName: r.sdkName ? String(r.sdkName) : undefined,
			sdkLanguage: r.sdkLanguage ? String(r.sdkLanguage) : undefined,
			sdkVersion: r.sdkVersion ? String(r.sdkVersion) : undefined,
			firstSeen: r.firstSeen ? String(r.firstSeen) : undefined,
			lastSeen: r.lastSeen ? String(r.lastSeen) : undefined,
		}));
	}

	async aggregateByService(window: QueryTimeRange): Promise<ServiceRollup[]> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const sql = `SELECT
				ServiceName AS serviceName,
				any(ResourceAttributes['deployment.environment']) AS environment,
				any(ResourceAttributes['k8s.cluster.name']) AS clusterId,
				CAST(COUNT(*) AS INTEGER) AS requestCount,
				groupUniqArray(SpanAttributes['gen_ai.request.model']) AS models,
				groupUniqArray(SpanAttributes['gen_ai.system']) AS providers
			FROM ${tracesTable}
			WHERE ${timeRangeClause(window)} AND ${aiSelectorToClickHouse()}
			GROUP BY ServiceName`;
		const result = await queryConnectorTraces(sql, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return ((data as Record<string, unknown>[]) || []).map((r) => ({
			serviceName: String(r.serviceName ?? ""),
			environment: String(r.environment ?? ""),
			clusterId: String(r.clusterId ?? ""),
			requestCount: Number(r.requestCount) || 0,
			models: ((r.models as string[]) || []).filter(Boolean),
			providers: ((r.providers as string[]) || []).filter(Boolean),
		}));
	}

	async sampleTracesForGraph(
		query: OpenLITQuery,
		maxTraces: number
	): Promise<NormalizedSpan[]> {
		const tracesTable = await resolveTracesTableRef(this.dbConfigId);
		const params = toMetricParams(query, this.dbConfigId);
		const where = [
			getFilterWhereCondition(params, true),
			query.aiSelector !== false ? aiSelectorToClickHouse() : "",
		]
			.filter(Boolean)
			.join(" AND ");
		const traceIdSql = `SELECT DISTINCT TraceId FROM ${tracesTable}
			WHERE ${where}
			ORDER BY TraceId
			LIMIT ${Number(maxTraces) || 100}`;
		const idResult = await queryConnectorTraces(traceIdSql, this.dbConfigId);
		assertLegacyReadSucceeded(idResult);
		const idRows = idResult.data;
		const traceIds = ((idRows as { TraceId?: string }[]) || [])
			.map((r) => r.TraceId)
			.filter((id): id is string => !!id)
			.map((id) => `'${escapeCH(id)}'`);
		if (traceIds.length === 0) return [];
		const spanSql = `SELECT * FROM ${tracesTable}
			WHERE TraceId IN (${traceIds.join(", ")})
			ORDER BY Timestamp ASC
			LIMIT 50000`;
		const result = await queryConnectorTraces(spanSql, this.dbConfigId);
		assertLegacyReadSucceeded(result);
		const { data } = result;
		return ((data as Record<string, unknown>[]) || []).map(normalizeSpanRow);
	}
}

function spanFields() {
	return [
		{ name: "traceId", type: "string" as const },
		{ name: "spanId", type: "string" as const },
		{ name: "name", type: "string" as const },
		{ name: "timestamp", type: "time" as const },
		{ name: "durationNs", type: "number" as const },
	];
}

function paramsForWindow(window: QueryTimeRange, databaseConfigId?: string) {
	return {
		timeLimit: {
			start: window.start.toISOString(),
			end: window.end.toISOString(),
			type: "CUSTOM",
		},
		databaseConfigId,
	} as unknown as Parameters<typeof getAttributeKeys>[0];
}

function dedupeKeys(result: unknown): string[] {
	const r = result as Record<string, unknown>;
	const out = new Set<string>();
	for (const value of Object.values(r)) {
		if (Array.isArray(value)) {
			for (const v of value) if (typeof v === "string") out.add(v);
		}
	}
	return Array.from(out);
}

/** Factory used by the registry. */
export const clickHouseAdapterFactory = {
	type: "clickhouse",
	create: (descriptor: TelemetrySourceDescriptor): DataSourceAdapter =>
		new ClickHouseAdapter(descriptor),
	describe: (): SourceTypeDescriptor => ({
		type: "clickhouse",
		displayName: "ClickHouse",
		declaredSignals: ["traces", "logs", "metrics"],
		capabilities: {
			traceTree: true,
			spanEvents: true,
			serverAggregation: true,
			spanMutation: true,
			distinctValues: true,
			crossTraceSession: true,
			rawQuery: true,
			contentSearch: true,
		},
		correlation: {
			crossSignal: true,
			keys: ["traceId", "spanId", "service", "session"],
		},
		// Built-in source: connection comes from the project's DB config, so the
		// external add/edit form needs no config fields.
		configFields: [],
		authStyle: "none",
	}),
};
