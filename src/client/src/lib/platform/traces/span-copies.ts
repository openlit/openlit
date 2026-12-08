/**
 * SQL helpers for spans that were written to the traces table more than once
 * (exporter retries, collector fan-out). Every read that shows or counts spans
 * reduces the copies to one logical span with these rules:
 *
 * - Identity is (TraceId, SpanId). A row with an empty SpanId has no identity,
 *   so each such row stays a span of its own.
 * - When copies differ, the kept copy is the one with the most span attributes
 *   (it carries the messages, tokens and cost), then an error copy, then the
 *   longest, then a content hash so the same copy wins on every read.
 */

export const SPAN_ERROR_STATUSES = "('STATUS_CODE_ERROR', 'Error', 'ERROR')";

function col(prefix: string, name: string) {
	return prefix ? `${prefix}.${name}` : name;
}

/** Span identity: SpanId, or a fresh value per row when SpanId is empty. */
export function spanKeySql(prefix = "") {
	const spanId = col(prefix, "SpanId");
	return `if(empty(${spanId}), toString(generateUUIDv4()), ${spanId})`;
}

/** `LIMIT 1 BY` clause that keeps one row per span. */
export function limitOneBySpanSql(prefix = "") {
	return `LIMIT 1 BY ${col(prefix, "TraceId")}, ${spanKeySql(prefix)}`;
}

/** `ORDER BY` terms, best copy first; append after the caller's own order. */
export function spanCopyOrderSql(prefix = "") {
	return [
		`length(${col(prefix, "SpanAttributes")}) DESC`,
		`(${col(prefix, "StatusCode")} IN ${SPAN_ERROR_STATUSES}) DESC`,
		`${col(prefix, "Duration")} DESC`,
		`${spanCopyHashSql(prefix)} DESC`,
	].join(", ");
}

/** The same precedence as a tuple, for `argMax(value, rank)`. */
export function spanCopyRankSql(prefix = "") {
	return `tuple(length(${col(prefix, "SpanAttributes")}), ${col(
		prefix,
		"StatusCode"
	)} IN ${SPAN_ERROR_STATUSES}, ${col(prefix, "Duration")}, ${spanCopyHashSql(prefix)})`;
}

function spanCopyHashSql(prefix: string) {
	return `cityHash64(${col(prefix, "SpanAttributes")}, ${col(
		prefix,
		"ResourceAttributes"
	)}, ${col(prefix, "StatusCode")})`;
}

/**
 * Rows for time-series summaries, one per span: start, duration, cost and
 * total tokens taken from the preferred copy. Callers aggregate over
 * `SpanStart`, `SpanDuration`, `SpanCost` and `SpanTokens` (distinct names, so
 * ClickHouse doesn't resolve them back into these aggregates).
 */
export function dedupedSpanSummaryRowsSql(table: string, where: string) {
	const rank = spanCopyRankSql();
	return `SELECT
			TraceId,
			min(Timestamp) AS SpanStart,
			max(Duration) AS SpanDuration,
			argMax(toFloat64OrZero(SpanAttributes['gen_ai.usage.cost']), ${rank}) AS SpanCost,
			argMax(toInt64OrZero(SpanAttributes['gen_ai.usage.total_tokens']), ${rank}) AS SpanTokens
		FROM ${table}
		WHERE ${where}
		GROUP BY TraceId, ${spanKeySql()}`;
}
