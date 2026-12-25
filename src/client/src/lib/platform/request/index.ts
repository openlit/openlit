import { MetricParams } from "../common";
import { getSummaryBucket } from "../observability";
import { queryTracesSql, tracesTableRef } from "../traces/clickhouse-read";
import {
	SPAN_ERROR_STATUSES,
	dedupedSpanSummaryRowsSql,
	limitOneBySpanSql,
	spanCopyOrderSql,
	spanKeySql,
} from "../traces/span-copies";
import {
	getTraceMappingKeyFullPath,
	getTraceMappingKeyFullPaths,
	buildHierarchy,
} from "@/helpers/server/trace";
import { SYNTHETIC_SPAN_ID_PREFIX } from "@/helpers/client/trace";
import { USAGE_WRAPPER_OPERATIONS } from "@/constants/traces";
import { CODING_AGENT_ATTR } from "@/lib/platform/coding-agents/table-details";
import {
	dateTruncGroupingLogic,
	getFilterPreviousParams,
	getFilterWhereCondition,
	getSpanListWhereCondition,
	getTimeRangeWhereCondition,
} from "@/helpers/server/platform";
import { hasGenerationHealthFilter } from "@/lib/platform/generation-health/classify";
import { hasAgentLoopFilter } from "@/lib/platform/agent-loop/classify";
import {
	escapeClickHouseString,
	buildRequestsOrderByClause,
} from "@/lib/clickhouse-escape";

export async function getRequestPerTime(params: MetricParams) {
	const { start, end } = params.timeLimit;
	const dateTrunc = dateTruncGroupingLogic(end as Date, start as Date);
	const table = await tracesTableRef(params.databaseConfigId);

	const query = `
		SELECT
			CAST(COUNT(*) AS INTEGER) AS total,
			formatDateTime(DATE_TRUNC('${dateTrunc}', Timestamp), '%Y/%m/%d %R') AS request_time
		FROM
			${table}
		WHERE ${getFilterWhereCondition({ ...params, operationType: "llm" }, true)}
		GROUP BY
			request_time
		ORDER BY
			request_time;
		`;

	return queryTracesSql(query, params.databaseConfigId);
}

export async function getTotalRequests(params: MetricParams) {
	const table = await tracesTableRef(params.databaseConfigId);
	const commonQuery = (parameters: MetricParams) => `
		SELECT
			COUNT(*) AS total_requests,
			'${escapeClickHouseString(String(params.timeLimit.start))}' as start_date
		FROM ${table}
		WHERE ${getFilterWhereCondition(parameters, true)}	
	`;

	const previousWhereParams = getFilterPreviousParams(params);
	const query = `
		SELECT
			CAST(current_data.total_requests AS INTEGER) AS total_requests,
			CAST(previous_day.total_requests AS INTEGER) AS previous_total_requests
		FROM
			(
				${commonQuery(params)}
			) as current_data
			JOIN
			(
				${commonQuery(previousWhereParams)}
			) as previous_day
		ON
			current_data.start_date = previous_day.start_date;
	`;

	return queryTracesSql(query, params.databaseConfigId);
}

export async function getAverageRequestDuration(params: MetricParams) {
	const table = await tracesTableRef(params.databaseConfigId);
	const keyPath = `${getTraceMappingKeyFullPath("requestDuration")}`;

	const commonQuery = (parameters: MetricParams) => `
		SELECT
			AVG(${keyPath}) AS average_duration,
			'${escapeClickHouseString(String(params.timeLimit.start))}' as start_date
		FROM ${table}
		WHERE ${getFilterWhereCondition(parameters, true)} AND isFinite(${keyPath})
	`;

	const currentWhereParams = params;
	const previousWhereParams = getFilterPreviousParams(currentWhereParams);

	const query = `
		SELECT
			CAST(current_data.average_duration AS FLOAT) AS average_duration,
			CAST(previous_day.average_duration AS FLOAT) AS previous_average_duration
		FROM
			(
				${commonQuery(currentWhereParams)}
			) as current_data
			JOIN
			(
				${commonQuery(previousWhereParams)}
			) as previous_day
		ON
			current_data.start_date = previous_day.start_date;
	`;

	return queryTracesSql(query, params.databaseConfigId);
}

export async function getRequestsConfig(params: MetricParams) {
	const table = await tracesTableRef(params.databaseConfigId);
	const select: string[] = [];

	// Provider filter source list. Folds three attribute namespaces
	// into one flat set so the "Provider" dropdown in the filter bar
	// can act as a universal traffic-shaper:
	//   • gen_ai.system   — LLM provider on regular GenAI spans
	//   • db.system       — vector-DB provider on retrieval spans
	//   • coding_agent.client — coding-agent vendor (cursor / codex /
	//     claude_code) on every span we emit from the CLI hook. We
	//     surface it here (rather than building a separate "Vendor"
	//     filter) so operators can untick e.g. "cursor" to hide all
	//     of that vendor's telemetry from any view — the user asked
	//     for vendor visibility without a new control. The WHERE
	//     side of this fold lives in helpers/server/platform.ts.
	// LLM provider lives on gen_ai.provider.name (OTel 1.30+) with a
	// gen_ai.system fallback for legacy spans; fold both plus the
	// vector-DB (db.system) and coding-agent (coding_agent.client)
	// namespaces so the "Provider" dropdown is a universal traffic-shaper.
	const llmProviderArrays = (getTraceMappingKeyFullPaths("provider") as string[])
		.map(
			(path) =>
				`arrayFilter(x -> x != '', groupArray(DISTINCT SpanAttributes['${path}']))`
		)
		.join(",\n\t\t\t");
	select.push(
		`arrayConcat(
			${llmProviderArrays},
			arrayFilter(x -> x != '', groupArray(DISTINCT SpanAttributes['${getTraceMappingKeyFullPath(
			"system"
		)}'])),
			arrayFilter(x -> x != '', groupArray(DISTINCT SpanAttributes['coding_agent.client']))
		) AS providers`
	);

	select.push(
		`CAST(MAX(toFloat64OrZero(SpanAttributes['${getTraceMappingKeyFullPath(
			"cost"
		)}'])) AS FLOAT) AS maxCost`
	);

	select.push(
		`arrayFilter(x -> x != '', ARRAY_AGG(DISTINCT SpanAttributes['${getTraceMappingKeyFullPath(
			"model"
		)}'])) AS models`
	);

	select.push(
		`arrayFilter(x -> x != '', ARRAY_AGG(DISTINCT SpanAttributes['${getTraceMappingKeyFullPath(
			"type"
		)}'])) AS traceTypes`
	);

	select.push(`CAST(COUNT(*) AS INTEGER) AS totalRows`);

	select.push(
		`arrayFilter(x -> x != '', ARRAY_AGG(DISTINCT ResourceAttributes['${getTraceMappingKeyFullPath(
			"applicationName"
		)}'])) AS applicationNames`
	);

	select.push(
		`arrayFilter(x -> x != '', ARRAY_AGG(DISTINCT SpanName)) AS spanNames`
	);

	select.push(
		`arrayFilter(x -> x != '', ARRAY_AGG(DISTINCT ServiceName)) AS services`
	);

	select.push(
		`arrayFilter(x -> x != '', ARRAY_AGG(DISTINCT ResourceAttributes['deployment.environment'])) AS environments`
	);

	const query = `SELECT ${select.join(", ")} FROM ${table}
			WHERE ${getFilterWhereCondition(params, true)}`;

	return queryTracesSql(query, params.databaseConfigId);
}

/** The span-list filter without the agent-loop subquery, which spans the whole trace. */
function rowLevelSpanListWhere(params: MetricParams, where: string): string {
	if (!hasAgentLoopFilter(params.selectedConfig?.agentLoop)) return where;
	return getSpanListWhereCondition({
		...params,
		selectedConfig: { ...params.selectedConfig, agentLoop: undefined },
	}).where;
}

export async function getRequests(params: MetricParams) {
	const { where, err: whereErr } = getSpanListWhereCondition(params);
	if (whereErr) return { err: whereErr };
	const rowWhere = rowLevelSpanListWhere(params, where);
	const table = await tracesTableRef(params.databaseConfigId);
	const { limit = 10, offset = 0 } = params;
	const oneRowPerTrace =
		hasGenerationHealthFilter(params.selectedConfig?.generationHealth) ||
		hasAgentLoopFilter(params.selectedConfig?.agentLoop);
	// Count distinct spans, not rows: a span exported twice is one span.
	const totalExpr = oneRowPerTrace
		? "CAST(uniqExact(TraceId) AS INTEGER)"
		: `CAST(uniqExact(TraceId, ${spanKeySql()}) AS INTEGER)`;

	const countQuery = `SELECT ${totalExpr} AS total	FROM ${table}
		WHERE ${where}`;

	const { data: dataTotal, err: errTotal } = await queryTracesSql(
		countQuery,
		params.databaseConfigId
	);
	if (errTotal) {
		return {
			err: errTotal,
		};
	}

	const orderBy =
		params.sorting && params.sorting.type && params.sorting.direction
			? buildRequestsOrderByClause(params.sorting.type, params.sorting.direction)
			: `ORDER BY Timestamp desc `;
	const limitBy = oneRowPerTrace ? "LIMIT 1 BY TraceId" : limitOneBySpanSql();

	// Page on span identity first so the sort only touches the sort column,
	// then read full rows (heavy map columns) for that page alone. The row read
	// takes no LIMIT: the ids already bound it. Duplicate exports of a span
	// match the same id, so both reads collapse them with LIMIT 1 BY, ordering
	// the copies so the same one wins on every read.
	//
	// Copies of a span can differ in payload, so the row read keeps only copies
	// that match the filter (a search may hit one copy only). The check comes
	// after the id match, so with short-circuit AND it runs on the page's rows,
	// not the window. The agent-loop filter is a trace-level subquery over the
	// window: the page already holds only its traces, so the check leaves it out
	// and repeats only the row-level predicates (search, generation health, ...).
	const copyMatch = rowWhere ? `\n\t\tAND (${rowWhere})` : "";
	const query = `SELECT *	FROM ${table}
		WHERE ${getTimeRangeWhereCondition(params) || "1"}
		AND (Timestamp, TraceId, SpanId) IN (
			SELECT Timestamp, TraceId, SpanId
			FROM ${table}
			WHERE ${where}
			${orderBy}
			${limitBy}
			LIMIT ${limit}
			OFFSET ${offset}
		)${copyMatch}
		${orderBy.trim()}, ${spanCopyOrderSql()}
		${limitBy}`;

	const { data, err } = await queryTracesSql(query, params.databaseConfigId);
	return {
		err,
		records: data,
		total: (dataTotal as any[])?.[0]?.total || 0,
	};
}

const TRACE_ERROR_STATUS = SPAN_ERROR_STATUSES;

function boundedInteger(value: unknown, fallback: number, max: number): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(0, Math.trunc(parsed)));
}

function traceSummaryDirection(sorting?: { type?: string; direction?: string }): "ASC" | "DESC" {
	if (sorting?.type === "Timestamp" && sorting.direction === "asc") return "ASC";
	return "DESC";
}

/**
 * Return one representative row for each trace.
 *
 * Page the trace ids that match the active filter first, then aggregate only
 * that page inside the same time window. The root is an empty or all-zero
 * parent, with SpanId as the tie-break. Events and Links are omitted: the
 * table stores them as flattened arrays (`Events.Timestamp`, …), and the
 * detail route loads the chosen span on open.
 */
export async function getTraceSummaries(params: MetricParams) {
	const limit = Math.max(1, boundedInteger(params.limit, 10, 500));
	const offset = boundedInteger(params.offset, 0, 1_000_000);
	const direction = traceSummaryDirection(params.sorting);
	const { where: listWhere, err: whereErr } = getSpanListWhereCondition(params);
	if (whereErr) return { err: whereErr };
	const where = listWhere || "1";
	const timeWhere =
		getTimeRangeWhereCondition(params).replaceAll("Timestamp", "t.Timestamp") || "1";
	// Same root rule as pickRootSpan: empty parent, or the 16-zero placeholder.
	const rootRank =
		"if(empty(t.ParentSpanId) OR t.ParentSpanId = '0000000000000000', 0, 1)";
	const rootOrder = `tuple(${rootRank}, t.Timestamp, t.SpanId)`;
	const table = await tracesTableRef(params.databaseConfigId);

	const countQuery = `SELECT CAST(uniqExact(TraceId) AS INTEGER) AS total
		FROM ${table}
		WHERE ${where}`;

	const { data: dataTotal, err: errTotal } = await queryTracesSql(countQuery, params.databaseConfigId);
	if (errTotal) return { err: errTotal };

	// The page's trace ids, in page order, as one scalar subquery: a CTE would
	// run its filters (a content search scans the window) once per reference.
	// The IN keeps heavy map columns to the page's traces and uses the TraceId
	// index; ClickHouse 24.4 rejects `has(page_ids, …)` here.
	const query = `WITH (
		SELECT groupArray(TraceId) FROM (
			SELECT
				TraceId,
				min(Timestamp) AS TraceStart
			FROM ${table}
			WHERE ${where}
			GROUP BY TraceId
			ORDER BY TraceStart ${direction}, TraceId
			LIMIT ${limit}
			OFFSET ${offset}
		)
	) AS page_ids
	SELECT
		t.TraceId AS TraceId,
		argMin(t.SpanId, ${rootOrder}) AS SpanId,
		argMin(t.ParentSpanId, ${rootOrder}) AS ParentSpanId,
		argMin(t.TraceState, ${rootOrder}) AS TraceState,
		argMin(t.SpanName, ${rootOrder}) AS SpanName,
		argMin(t.SpanKind, ${rootOrder}) AS SpanKind,
		argMin(t.ServiceName, ${rootOrder}) AS ServiceName,
		argMin(t.ResourceAttributes, ${rootOrder}) AS ResourceAttributes,
		argMin(t.ScopeName, ${rootOrder}) AS ScopeName,
		argMin(t.ScopeVersion, ${rootOrder}) AS ScopeVersion,
		argMin(t.SpanAttributes, ${rootOrder}) AS SpanAttributes,
		min(t.Timestamp) AS Timestamp,
		toString(
			greatest(
				toInt64(0),
				toUnixTimestamp64Nano(max(addNanoseconds(t.Timestamp, toInt64(t.Duration)))) -
				toUnixTimestamp64Nano(min(t.Timestamp))
			)
		) AS Duration,
		if(countIf(t.SpanError) > 0, 'STATUS_CODE_ERROR', argMin(t.StatusCode, ${rootOrder})) AS StatusCode,
		argMaxIf(t.StatusMessage, t.Timestamp, notEmpty(t.StatusMessage)) AS StatusMessage,
		CAST(count() AS INTEGER) AS SpanCount,
		CAST(countIf(t.SpanError) AS INTEGER) AS ErrorCount,
		${traceTokensSql()} AS TraceTokens
	FROM (
		SELECT
			TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind,
			ServiceName, ResourceAttributes, ScopeName, ScopeVersion,
			SpanAttributes, Timestamp, Duration, StatusCode, StatusMessage,
			max(t.StatusCode IN ${TRACE_ERROR_STATUS}) OVER (
				PARTITION BY t.TraceId, ${spanKeySql("t")}
			) AS SpanError
		FROM ${table} AS t
		WHERE ${timeWhere} AND t.TraceId IN (SELECT arrayJoin(page_ids))
		ORDER BY t.TraceId, t.SpanId, ${spanCopyOrderSql("t")}
		${limitOneBySpanSql("t")}
	) AS t
	GROUP BY t.TraceId
	ORDER BY indexOf(page_ids, t.TraceId)`;

	const { data, err } = await queryTracesSql(query, params.databaseConfigId);
	return {
		err,
		records: data,
		total: (dataTotal as any[])?.[0]?.total || 0,
	};
}

/**
 * Tokens across a trace's spans, for traces whose root span reports none
 * (agent frameworks put usage on the LLM child spans, not on the agent span).
 * Matches `getHierarchyUsageTotals`: each token value is the first positive
 * one among its mapped attributes, a span without a total counts input plus
 * output, and wrapper spans count only when no other span reports usage.
 */
function traceTokensSql() {
	const attr = (key: "totalTokens" | "promptTokens" | "completionTokens") => {
		const values = (getTraceMappingKeyFullPaths(key) as string[]).map(
			(path) => `nullIf(toInt64OrZero(t.SpanAttributes['${path}']), 0)`
		);
		return `coalesce(${values.join(", ")}, 0)`;
	};
	const spanTokens = `if(${attr("totalTokens")} > 0, ${attr("totalTokens")}, ${attr(
		"promptTokens"
	)} + ${attr("completionTokens")})`;
	const operation = `t.SpanAttributes['${getTraceMappingKeyFullPath("type")}']`;
	const wrappers = USAGE_WRAPPER_OPERATIONS.map((op) => `'${op}'`).join(", ");
	const callTokens = `SUMIf(${spanTokens}, ${operation} NOT IN (${wrappers}))`;
	return `CAST(if(${callTokens} > 0, ${callTokens}, SUM(${spanTokens})) AS INTEGER)`;
}

export async function getTraceSummarySeries(params: MetricParams) {
	const bucket = getSummaryBucket(params);
	const labelFormat = bucket === "hour" ? "%m/%d %H:00" : bucket === "month" ? "%Y/%m" : "%Y/%m/%d";
	const table = await tracesTableRef(params.databaseConfigId);
	const where = getFilterWhereCondition(params, true);
	const query = `SELECT
		formatDateTime(DATE_TRUNC('${bucket}', SpanStart), '${labelFormat}') AS label,
		CAST(uniqExact(TraceId) AS INTEGER) AS count,
		CAST(avg(SpanDuration) * 1e-9 AS FLOAT) AS avgDuration,
		CAST(SUM(SpanCost) AS FLOAT) AS cost,
		CAST(SUM(SpanTokens) AS INTEGER) AS tokens
		FROM (${dedupedSpanSummaryRowsSql(table, where)})
		GROUP BY label
		ORDER BY min(SpanStart)`;
	const { data, err } = await queryTracesSql(query, params.databaseConfigId);
	const buckets = (data as Record<string, unknown>[]) || [];
	return {
		err,
		bucket,
		buckets,
		total: buckets.reduce((sum, row) => sum + Number(row.count || 0), 0),
		peak: buckets.reduce((max, row) => Math.max(max, Number(row.count || 0)), 0),
		freshness: "live" as const,
		truncated: false,
	};
}

export async function getRequestViaSpanId(spanId: string, databaseConfigId?: string) {
	const table = await tracesTableRef(databaseConfigId);
	const safeSpanId = escapeClickHouseString(String(spanId ?? ""));
	const query = `SELECT *	FROM ${table}
		WHERE SpanId='${safeSpanId}'`;

	const { data, err } = await queryTracesSql(query, databaseConfigId);
	return {
		err,
		record: (data as unknown[])?.[0],
	};
}

export async function getRequestViaTraceId(traceId: string, databaseConfigId?: string) {
	const table = await tracesTableRef(databaseConfigId);
	const safeTraceId = escapeClickHouseString(String(traceId ?? ""));
	const query = `SELECT *	FROM ${table} WHERE ${getTraceMappingKeyFullPath(
		"id"
	)}='${safeTraceId}'`;

	const { data, err } = await queryTracesSql(query, databaseConfigId);
	return {
		err,
		record: (data as unknown[])?.[0],
	};
}

export async function getHeirarchyViaSpanId(spanId: string, databaseConfigId?: string) {
	const table = await tracesTableRef(databaseConfigId);
	// Step 1: resolve the source span. We need:
	//   - TraceId (the usual "show every span in the trace" path)
	//   - coding_agent.session.id (so coding-agent sessions whose CLI
	//     emitted multiple independent traces still render as one
	//     conversation)
	//   - coding_agent.agent.parent_id (resource attr, set on subagent
	//     hooks). When this is set, the chat we should display is the
	//     PARENT's chat — fold this subagent's spans into the parent
	//     trace, and union with the parent's own session_id, and with
	//     all sibling subagents.
	const safeSpanId = escapeClickHouseString(String(spanId ?? ""));
	const sourceSpanQuery = `
		SELECT
			TraceId,
			SpanAttributes['coding_agent.session.id'] AS CodingSessionId,
			coalesce(
				nullIf(ResourceAttributes['coding_agent.agent.parent_id'], ''),
				nullIf(SpanAttributes['coding_agent.agent.parent_id'], '')
			) AS CodingParentId
		FROM ${table}
		WHERE SpanId = '${safeSpanId}'
		LIMIT 1`;

	const { data: sourceData, err: sourceErr } = await queryTracesSql(
		sourceSpanQuery,
		databaseConfigId
	);

	if (sourceErr || !Array.isArray(sourceData) || sourceData.length === 0) {
		return { err: "Span not found", record: {} };
	}

	const traceId = sourceData[0].TraceId as string | undefined;
	const ownSessionId = (sourceData[0].CodingSessionId || "") as string;
	const parentId = (sourceData[0].CodingParentId || "") as string;
	// The chat id we display is the parent's id when the source span
	// is a subagent's; otherwise it's the source span's own session.
	const codingSessionId = parentId || ownSessionId;
	if (!traceId && !codingSessionId) {
		return { err: "TraceId not found for span", record: {} };
	}

	// Step 2: fetch every span we care about. For coding-agent sessions
	// we union three sources:
	//   - this trace (TraceId match — same hook invocation)
	//   - all spans whose own session_id == chat id (the parent's own
	//     spans when we opened from a subagent, or any spans that
	//     share the chat id directly)
	//   - all subagent spans pointing at this chat id (resource OR
	//     span attribute parent_id match — folds subagents into the
	//     parent's chat thread regardless of which session emitted them)
	const safeTraceId = escapeClickHouseString(String(traceId ?? ""));
	const filterClause = codingSessionId
		? `(${getTraceMappingKeyFullPath(
				"id"
			)} = '${safeTraceId}' OR SpanAttributes['coding_agent.session.id'] = '${escapeClickHouseString(codingSessionId)}' OR ResourceAttributes['coding_agent.agent.parent_id'] = '${escapeClickHouseString(codingSessionId)}' OR SpanAttributes['coding_agent.agent.parent_id'] = '${escapeClickHouseString(codingSessionId)}')`
		: `${getTraceMappingKeyFullPath("id")} = '${safeTraceId}'`;

	// Span columns shared by the hierarchy SELECT. Coding-agent sessions
	// can exceed a few thousand spans (tool noise); a naive
	// `ORDER BY Timestamp ASC LIMIT 5000` kept the *oldest* slice and
	// dropped recent user prompts / assistant replies from Chat view.
	// For coding sessions we:
	//   1. take the newest window (DESC + limit),
	//   2. UNION any prompt/response-bearing turns so Chat never loses
	//      conversation turns that fell outside that window,
	//   3. re-sort ascending in JS before building the tree.
	const spanSelectColumns = `
			${getTraceMappingKeyFullPath("id")},
			${getTraceMappingKeyFullPath("parentSpanId")},
			${getTraceMappingKeyFullPath("spanId")},
			${getTraceMappingKeyFullPath("spanName")},
			${getTraceMappingKeyFullPath("requestDuration")},
			toFloat64OrZero(SpanAttributes['${getTraceMappingKeyFullPath("cost")}']) AS Cost,
			Timestamp,
			StatusCode,
			StatusMessage,
			ServiceName,
			SpanKind,
			TraceState,
			ScopeName,
			ScopeVersion,
			SpanAttributes,
			ResourceAttributes,
			Events,
			Links`;

	const allSpansQuery = codingSessionId
		? `
		SELECT * FROM (
			SELECT ${spanSelectColumns}
			FROM ${table}
			WHERE ${filterClause}
			ORDER BY Timestamp DESC, ${spanCopyOrderSql()}
			${limitOneBySpanSql()}
			LIMIT 8000
		)
		UNION DISTINCT
		SELECT * FROM (
			SELECT ${spanSelectColumns}
			FROM ${table}
			WHERE ${filterClause}
			  AND (
				notEmpty(SpanAttributes['gen_ai.input.messages'])
				OR notEmpty(SpanAttributes['gen_ai.output.messages'])
				OR SpanAttributes['coding_agent.llm.turn.kind'] IN ('prompt', 'response', 'thought', 'user_prompt', 'assistant_only')
			  )
			ORDER BY Timestamp DESC, ${spanCopyOrderSql()}
			${limitOneBySpanSql()}
			LIMIT 2000
		)
		`
		: `
		SELECT ${spanSelectColumns}
		FROM ${table}
		WHERE ${filterClause}
		ORDER BY Timestamp ASC, ${spanCopyOrderSql()}
		${limitOneBySpanSql()}
		LIMIT 5000`;

	const { data: allSpansRaw, err: allSpansErr } = await queryTracesSql(
		allSpansQuery,
		databaseConfigId
	);

	const allSpans = Array.isArray(allSpansRaw)
		? codingSessionId
			? [...allSpansRaw].sort((a: any, b: any) => {
					const ta = a?.Timestamp ? new Date(a.Timestamp).getTime() : 0;
					const tb = b?.Timestamp ? new Date(b.Timestamp).getTime() : 0;
					return ta - tb;
				})
			: allSpansRaw
		: allSpansRaw;

	if (allSpansErr || !Array.isArray(allSpans) || allSpans.length === 0) {
		return { err: "Failed to fetch trace spans", record: {} };
	}

	// Step 3: Build the hierarchy tree in JS.
	// - For coding-agent sessions, prefer the explicit `coding_agent.session`
	//   span as the root (synthesizing one if absent), then attach every
	//   other span as a child. This works whether the CLI emitted one
	//   shared TraceId or many independent traces.
	// - For other traces, fall back to the regular ParentSpanId-based
	//   buildHierarchy.
	if (codingSessionId) {
		const heirarchy = buildCodingSessionHierarchy(
			allSpans as any[],
			codingSessionId
		);
		if (!heirarchy) {
			return { err: "Error building hierarchy", record: {} };
		}
		return { err: null, record: heirarchy };
	}

	const heirarchy = buildHierarchy(allSpans as any[]);

	if (!heirarchy) {
		return { err: "Error building hierarchy", record: {} };
	}

	return { err: null, record: heirarchy };
}

const MESSAGE_ATTRIBUTES = ["gen_ai.input.messages", "gen_ai.output.messages"];

function attributeCount(row: { SpanAttributes?: unknown }) {
	const attrs = row?.SpanAttributes;
	return attrs && typeof attrs === "object" ? Object.keys(attrs).length : 0;
}

function hasMessages(row: { SpanAttributes?: unknown }) {
	const attrs = row?.SpanAttributes as Record<string, unknown> | undefined;
	return !!attrs && MESSAGE_ATTRIBUTES.some((key) => !!attrs[key]);
}

/**
 * One row per (TraceId, SpanId), in first-seen order. Duplicate exports of a
 * span collapse into the copy that carries messages (then the one with the
 * most attributes), and a message attribute only another copy has is copied
 * onto it, so Chat never loses a prompt or reply. Rows with an empty SpanId
 * have no identity and are all kept.
 */
export function uniqueSpans<
	T extends { TraceId?: unknown; SpanId?: unknown; SpanAttributes?: unknown },
>(rows: T[]): T[] {
	const order: (string | T)[] = [];
	const copies = new Map<string, T[]>();
	for (const row of rows) {
		if (!row?.SpanId) {
			order.push(row);
			continue;
		}
		const key = `${row.TraceId ?? ""}:${row.SpanId}`;
		const existing = copies.get(key);
		if (existing) {
			existing.push(row);
		} else {
			copies.set(key, [row]);
			order.push(key);
		}
	}
	return order.map((entry) =>
		typeof entry === "string" ? mergeSpanCopies(copies.get(entry)!) : entry
	);
}

function mergeSpanCopies<T extends { SpanAttributes?: unknown }>(copies: T[]): T {
	if (copies.length === 1) return copies[0];
	const best = copies.reduce((acc, row) => {
		const accScore = [Number(hasMessages(acc)), attributeCount(acc)];
		const rowScore = [Number(hasMessages(row)), attributeCount(row)];
		const better =
			rowScore[0] !== accScore[0] ? rowScore[0] > accScore[0] : rowScore[1] > accScore[1];
		return better ? row : acc;
	});
	const attrs = { ...((best.SpanAttributes as Record<string, unknown>) || {}) };
	for (const key of MESSAGE_ATTRIBUTES) {
		if (attrs[key]) continue;
		const donor = copies.find(
			(row) => (row.SpanAttributes as Record<string, unknown> | undefined)?.[key]
		);
		if (donor) attrs[key] = (donor.SpanAttributes as Record<string, unknown>)[key];
	}
	return { ...best, SpanAttributes: attrs };
}

/**
 * Coding-agent sessions span ≥ 1 trace because each hook invocation
 * historically produced its own trace. The session-detail UI needs a
 * single tree, so we synthesize one:
 *   - prefer the `coding_agent.session` span as the root when present,
 *   - otherwise mint a synthetic root node carrying the session id,
 *   - attach every other span as a direct child of the root.
 *
 * We deliberately don't try to honor ParentSpanId across traces — the
 * chat view flattens the tree anyway, and the timeline / tree views
 * still get a clean chronological list.
 */
function buildCodingSessionHierarchy(rows: any[], sessionId: string) {
	const spans = uniqueSpans(rows);
	if (spans.length === 0) return null;
	const sessionSpan = spans.find(
		(s) => s.SpanName === "coding_agent.session"
	);
	const earliest = spans.reduce((acc, s) => {
		const ts = s.Timestamp ? new Date(s.Timestamp).getTime() : 0;
		const accTs = acc?.Timestamp ? new Date(acc.Timestamp).getTime() : 0;
		return !acc || ts < accTs ? s : acc;
	}, undefined as any);
	// Whole-session wall-clock duration, mirroring `getCodingSessionDigest`'s
	// `greatest(reported coding_agent.session.duration_ms, max(start) - min(start))`.
	// The raw `coding_agent.session` span Duration is unreliable (frequently 0,
	// or just one hook invocation's slice), which is why the root node's time
	// didn't match the detail header's session Duration. We recompute it here so
	// the tree/timeline/graph root reflects the full session and matches the
	// header. The header itself sources its value from `sessionDigest`, so this
	// override is display-only for the hierarchy and can't regress it.
	const sessionDurationNs = (() => {
		let minTs = Number.POSITIVE_INFINITY;
		let maxTs = Number.NEGATIVE_INFINITY;
		let reportedMs = 0;
		for (const s of spans) {
			const ts = s.Timestamp ? new Date(s.Timestamp).getTime() : NaN;
			if (Number.isFinite(ts)) {
				if (ts < minTs) minTs = ts;
				if (ts > maxTs) maxTs = ts;
			}
			const reported = Number(
				s?.SpanAttributes?.[CODING_AGENT_ATTR.sessionDurationMs] || 0
			);
			if (Number.isFinite(reported) && reported > reportedMs) {
				reportedMs = reported;
			}
		}
		const wallClockMs =
			Number.isFinite(minTs) && Number.isFinite(maxTs) ? maxTs - minTs : 0;
		// ms → ns: `Duration` is nanoseconds (requestDuration offset is 1e-9).
		return Math.max(reportedMs, wallClockMs, 0) * 1e6;
	})();
	const root = sessionSpan
		? { ...sessionSpan, Duration: sessionDurationNs, children: [] as any[] }
		: {
				SpanId: `${SYNTHETIC_SPAN_ID_PREFIX}${sessionId}`,
				ParentSpanId: "",
				SpanName: "coding_agent.session",
				TraceId: earliest?.TraceId || "",
				Timestamp: earliest?.Timestamp || "",
				Duration: sessionDurationNs,
				Cost: 0,
				StatusCode: "",
				SpanAttributes: {
					"coding_agent.session.id": sessionId,
				},
				ResourceAttributes: earliest?.ResourceAttributes || {},
				children: [] as any[],
			};
	const sorted = [...spans].sort((a, b) => {
		const ta = a.Timestamp ? new Date(a.Timestamp).getTime() : 0;
		const tb = b.Timestamp ? new Date(b.Timestamp).getTime() : 0;
		return ta - tb;
	});
	for (const span of sorted) {
		if (span.SpanId === root.SpanId) continue;
		root.children.push({ ...span, children: [] });
	}
	return root;
}

export async function getRequestExist(databaseConfigId?: string) {
	const table = await tracesTableRef(databaseConfigId);
	const query = `SELECT COUNT(*) AS total_requests FROM ${table}`;
	return queryTracesSql(query, databaseConfigId);
}

export async function getAttributeKeys(params: MetricParams) {
	const table = await tracesTableRef(params.databaseConfigId);
	const spanKeysQuery = `
		SELECT DISTINCT arrayJoin(mapKeys(SpanAttributes)) AS key
		FROM ${table}
		WHERE ${getFilterWhereCondition(params, true)}
		ORDER BY key
		LIMIT 500
	`;

	const resourceKeysQuery = `
		SELECT DISTINCT arrayJoin(mapKeys(ResourceAttributes)) AS key
		FROM ${table}
		WHERE ${getFilterWhereCondition(params, true)}
		ORDER BY key
		LIMIT 500
	`;

	const [spanResult, resourceResult] = await Promise.all([
		queryTracesSql(spanKeysQuery, params.databaseConfigId),
		queryTracesSql(resourceKeysQuery, params.databaseConfigId),
	]);

	return {
		err: spanResult.err || resourceResult.err,
		spanAttributeKeys: (spanResult.data as { key: string }[] | undefined)?.map((r) => r.key) ?? [],
		resourceAttributeKeys: (resourceResult.data as { key: string }[] | undefined)?.map((r) => r.key) ?? [],
	};
}
