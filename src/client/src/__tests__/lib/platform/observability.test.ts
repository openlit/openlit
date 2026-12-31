jest.mock("@/lib/platform/common", () => ({
	OTEL_LOGS_TABLE_NAME: "otel_logs",
	OTEL_TRACES_TABLE_NAME: "otel_traces",
	OTEL_METRICS_GAUGE_TABLE_NAME: "otel_metrics_gauge",
	OTEL_METRICS_SUM_TABLE_NAME: "otel_metrics_sum",
	OTEL_METRICS_HISTOGRAM_TABLE_NAME: "otel_metrics_histogram",
	OTEL_METRICS_SUMMARY_TABLE_NAME: "otel_metrics_summary",
	OTEL_METRICS_EXPONENTIAL_HISTOGRAM_TABLE_NAME:
		"otel_metrics_exponential_histogram",
	dataCollector: jest.fn(),
}));

jest.mock("@/helpers/server/platform", () => ({
	agentScopeTraceIdsSql: jest.fn(() => ""),
	dateTruncGroupingLogic: jest.fn(() => "hour"),
	getFilterWhereCondition: jest.fn(() => "trace_filter = 1"),
}));

import { dataCollector } from "@/lib/platform/common";
import { agentScopeTraceIdsSql } from "@/helpers/server/platform";
import {
	getLogAttributeKeys,
	getLogByRowId,
	getLogs,
	getLogsConfig,
	getMetricAttributeKeys,
	getMetricDetail,
	getMetrics,
	getMetricsConfig,
	getSignalSummary,
} from "@/lib/platform/observability";

const params = {
	timeLimit: {
		type: "24H",
		start: "2026-05-15T00:00:00.000Z",
		end: "2026-05-16T00:00:00.000Z",
	},
	selectedConfig: {},
};

beforeEach(() => {
	jest.clearAllMocks();
	(agentScopeTraceIdsSql as jest.Mock).mockReturnValue("");
	(dataCollector as jest.Mock).mockResolvedValue({ data: [], err: null });
});

describe("observability platform queries", () => {
	it("builds logs config with log filters", async () => {
		await getLogsConfig({
			...params,
			selectedConfig: {
				services: ["api"],
				severities: ["ERROR"],
				customFilters: [
					{
						attributeType: "LogAttributes",
						key: "session.id",
						value: "abc'123",
					},
				],
			},
		} as any);

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).toContain("FROM otel_logs");
		expect(query).toContain("ServiceName IN ('api')");
		expect(query).toContain("lower(SeverityText) IN ('error')");
		expect(query).toContain("LogAttributes['session.id'] = 'abc\\'123'");
	});

	it("loads log attribute keys from log, resource, and scope maps", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ key: "log.key" }], err: null })
			.mockResolvedValueOnce({ data: [{ key: "resource.key" }], err: null })
			.mockResolvedValueOnce({ data: [{ key: "scope.key" }], err: null });

		const result = await getLogAttributeKeys(params as any);

		expect(result.logAttributeKeys).toEqual(["log.key"]);
		expect(result.resourceAttributeKeys).toEqual(["resource.key"]);
		expect(result.scopeAttributeKeys).toEqual(["scope.key"]);
		expect(dataCollector).toHaveBeenCalledTimes(3);
	});

	it("keeps only a named agent's logs, the ones linked to its traces", async () => {
		(agentScopeTraceIdsSql as jest.Mock).mockReturnValue("SELECT TraceId FROM agent_traces");
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ total: 1 }], err: null })
			.mockResolvedValueOnce({ data: [], err: null });

		const scoped = {
			...params,
			selectedConfig: {
				serviceNames: ["svc"],
				agentScope: { agentName: "triage" },
			},
		};
		await getLogs(scoped as any);

		expect(agentScopeTraceIdsSql).toHaveBeenCalledWith(expect.objectContaining(scoped));
		for (const [{ query }] of (dataCollector as jest.Mock).mock.calls) {
			expect(query).toContain("TraceId IN (SELECT TraceId FROM agent_traces)");
		}
	});

	it("leaves metrics scoped to the service under a named agent", async () => {
		(agentScopeTraceIdsSql as jest.Mock).mockReturnValue("SELECT TraceId FROM agent_traces");
		await getMetrics({
			...params,
			selectedConfig: { serviceNames: ["svc"], agentScope: { agentName: "triage" } },
		} as any);
		for (const [{ query }] of (dataCollector as jest.Mock).mock.calls) {
			expect(query).not.toContain("agent_traces");
			expect(query).toContain("ServiceName IN ('svc')");
		}
	});

	it("returns paginated logs and count", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ total: 12 }], err: null })
			.mockResolvedValueOnce({ data: [{ rowId: "1", Body: "hello" }], err: null });

		const result = await getLogs({
			...params,
			limit: 10,
			offset: 5,
			sorting: { type: "SeverityText", direction: "asc" },
		} as any);

		expect(result.total).toBe(12);
		expect(result.records).toEqual([{ rowId: "1", Body: "hello" }]);
		const query = (dataCollector as jest.Mock).mock.calls[1][0].query;
		expect(query).toContain("ORDER BY SeverityText ASC");
		expect(query).toContain("LIMIT 10");
		expect(query).toContain("OFFSET 5");
	});

	it("does not interpolate injected ORDER BY direction", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ total: 1 }], err: null })
			.mockResolvedValueOnce({ data: [], err: null });

		await getLogs({
			...params,
			sorting: { type: "SeverityText", direction: "ASC; SELECT 1" },
		} as any);

		const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
		expect(query).toContain("ORDER BY SeverityText DESC");
		expect(query).not.toContain("SELECT 1");
	});

	it("returns count errors before loading log records", async () => {
		(dataCollector as jest.Mock).mockResolvedValueOnce({ err: "count failed" });

		await expect(getLogs(params as any)).resolves.toEqual({ err: "count failed" });
		expect(dataCollector).toHaveBeenCalledTimes(1);
	});

	it("builds signal summaries for traces, logs, and metrics", async () => {
		(dataCollector as jest.Mock).mockResolvedValue({
			data: [{ label: "05/16 01:00", count: 4 }],
			err: null,
		});

		const trace = await getSignalSummary(params as any, "traces");
		const traceQuery = (dataCollector as jest.Mock).mock.calls[0][0].query;
		const logs = await getSignalSummary(params as any, "logs");
		const logsQuery = (dataCollector as jest.Mock).mock.calls[1][0].query;
		const metrics = await getSignalSummary(params as any, "metrics");
		const metricsQuery = (dataCollector as jest.Mock).mock.calls[2][0].query;

		expect(trace.total).toBe(4);
		expect(traceQuery).toContain("FROM otel_traces");
		expect(logsQuery).toContain("FROM otel_logs");
		expect(metricsQuery).toContain("UNION ALL");
		expect(logs.bucket).toBe("hour");
		expect(metrics.peak).toBe(4);
	});

	it("counts unique trace ids for a trace-level summary", async () => {
		await getSignalSummary(params as any, "traces", true);

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).toContain("uniqExact(TraceId)");
	});

	it("counts, costs and sums tokens once per span when a span is stored twice", async () => {
		await getSignalSummary(params as any, "traces");

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		// One row per span (rows without a SpanId stay separate) before COUNT and SUM.
		expect(query).toMatch(/GROUP BY TraceId, if\(empty\(SpanId\), toString\(generateUUIDv4\(\)\), SpanId\)\)/);
		expect(query).toContain("argMax(toFloat64OrZero(SpanAttributes['gen_ai.usage.cost']), tuple(length(SpanAttributes)");
		expect(query).toContain("argMax(toInt64OrZero(SpanAttributes['gen_ai.usage.total_tokens'])");
		expect(query).toContain("CAST(SUM(SpanTokens) AS INTEGER) AS tokens");
		expect(query).not.toMatch(/SUM\(toInt64OrZero/);
	});

	it("sanitizes log row ids before lookup", async () => {
		await getLogByRowId("abc123 OR 1=1");

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).toContain("= 12311");
		expect(query).not.toContain("OR 1=1");
	});

	it("builds metrics config and metric attribute keys across all metric tables", async () => {
		await getMetricsConfig({
			...params,
			selectedConfig: { metricTypes: ["gauge"], services: ["api"] },
		} as any);
		expect((dataCollector as jest.Mock).mock.calls[0][0].query).toContain(
			"otel_metrics_gauge"
		);
		expect((dataCollector as jest.Mock).mock.calls[0][0].query).not.toContain(
			"otel_metrics_sum"
		);

		(dataCollector as jest.Mock).mockClear();
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ key: "metric.key" }], err: null })
			.mockResolvedValueOnce({ data: [{ key: "resource.key" }], err: null })
			.mockResolvedValueOnce({ data: [{ key: "scope.key" }], err: null });

		const result = await getMetricAttributeKeys(params as any);

		expect(result.metricAttributeKeys).toEqual(["metric.key"]);
		expect(result.resourceAttributeKeys).toEqual(["resource.key"]);
		expect(result.scopeAttributeKeys).toEqual(["scope.key"]);
	});

	it("returns grouped metric rows with a total", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ total: 3 }], err: null })
			.mockResolvedValueOnce({ data: [{ metricName: "cpu", pointCount: 2 }], err: null });

		const result = await getMetrics({
			...params,
			limit: 20,
			offset: 10,
			selectedConfig: { metricTypes: ["sum"] },
		} as any);

		expect(result.total).toBe(3);
		expect(result.records).toEqual([{ metricName: "cpu", pointCount: 2 }]);
		const query = (dataCollector as jest.Mock).mock.calls[1][0].query;
		expect(query).toContain("GROUP BY MetricName, metric_type, ServiceName");
		expect(query).toContain("LIMIT 20");
		expect(query).toContain("OFFSET 10");
	});

	it("returns metric count errors before loading metric rows", async () => {
		(dataCollector as jest.Mock).mockResolvedValueOnce({ err: "metric count failed" });

		await expect(getMetrics(params as any)).resolves.toEqual({
			err: "metric count failed",
		});
		expect(dataCollector).toHaveBeenCalledTimes(1);
	});

	it("loads metric detail series and latest points with scoped filters", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ request_time: "2026/05/16 01:00", value: 1 }], err: null })
			.mockResolvedValueOnce({ data: [{ MetricName: "cpu.usage", metric_value: 2 }], err: null });

		const result = await getMetricDetail("cpu.usage", "gauge", "api", params as any);

		expect(result.series).toEqual([{ request_time: "2026/05/16 01:00", value: 1 }]);
		expect(result.points).toEqual([{ MetricName: "cpu.usage", metric_value: 2 }]);
		expect((dataCollector as jest.Mock).mock.calls[0][0].query).toContain(
			"MetricName = 'cpu.usage'"
		);
	});

	it("returns empty totals and default sort when log/metric payloads are sparse", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{}], err: null })
			.mockResolvedValueOnce({ data: [], err: "records failed" });

		await expect(getLogs(params as any)).resolves.toEqual({
			err: "records failed",
			records: [],
			total: 0,
		});
		expect((dataCollector as jest.Mock).mock.calls[1][0].query).toContain(
			"ORDER BY Timestamp desc"
		);

		(dataCollector as jest.Mock).mockClear();
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: null, err: null })
			.mockResolvedValueOnce({ data: [], err: null });

		await expect(getMetrics(params as any)).resolves.toEqual({
			err: null,
			records: [],
			total: 0,
		});
	});

	it("covers exceptions summaries, longer buckets, and empty summary data", async () => {
		(dataCollector as jest.Mock).mockResolvedValue({ data: null, err: null });

		const weekParams = {
			...params,
			timeLimit: {
				type: "CUSTOM",
				start: "2025-01-01T00:00:00.000Z",
				end: "2025-03-01T00:00:00.000Z",
			},
		};
		const week = await getSignalSummary(weekParams as any, "exceptions");
		expect(week.bucket).toBe("week");
		expect(week.total).toBe(0);
		expect(week.peak).toBe(0);
		expect((dataCollector as jest.Mock).mock.calls[0][0].query).toContain(
			"FROM otel_traces"
		);

		const monthParams = {
			...params,
			timeLimit: {
				type: "CUSTOM",
				start: "2024-01-01T00:00:00.000Z",
				end: "2025-06-01T00:00:00.000Z",
			},
		};
		const month = await getSignalSummary(monthParams as any, "logs");
		expect(month.bucket).toBe("month");
		expect((dataCollector as jest.Mock).mock.calls[1][0].query).toContain("%Y/%m");

		const dayParams = {
			...params,
			timeLimit: {
				type: "CUSTOM",
				start: "2026-01-01T00:00:00.000Z",
				end: "2026-01-20T00:00:00.000Z",
			},
		};
		const day = await getSignalSummary(dayParams as any, "metrics");
		expect(day.bucket).toBe("day");
	});

	it("applies Field/Resource/Scope custom filters and metric name filters", async () => {
		await getLogsConfig({
			...params,
			selectedConfig: {
				traceIds: ["t1"],
				spanIds: ["s1"],
				customFilters: [
					{ attributeType: "ResourceAttributes", key: "env", value: "prod" },
					{ attributeType: "ScopeAttributes", key: "lib", value: "otel" },
					{ attributeType: "Field", key: "SeverityText", value: "ERROR" },
					{ attributeType: "Field", key: "Drop;Me", value: "nope" },
					{ attributeType: "LogAttributes", key: "", value: "skip" },
				],
			},
		} as any);

		const logsQuery = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(logsQuery).toContain("ResourceAttributes['env'] = 'prod'");
		expect(logsQuery).toContain("ScopeAttributes['lib'] = 'otel'");
		expect(logsQuery).toContain("SeverityText = 'ERROR'");
		expect(logsQuery).toContain("TraceId IN ('t1')");
		expect(logsQuery).toContain("SpanId IN ('s1')");

		(dataCollector as jest.Mock).mockClear();
		await getMetricsConfig({
			...params,
			selectedConfig: {
				metricNames: ["cpu"],
				customFilters: [
					{ attributeType: "Attributes", key: "host", value: "a" },
					{ attributeType: "Field", key: "MetricName", value: "cpu" },
				],
			},
		} as any);
		const metricsQuery = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(metricsQuery).toContain("MetricName IN ('cpu')");
		expect(metricsQuery).toContain("Attributes['host'] = 'a'");
		expect(metricsQuery).toContain("MetricName = 'cpu'");
	});

	it("propagates attribute-key query errors and sanitizes empty row ids", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [], err: "log keys failed" })
			.mockResolvedValueOnce({ data: [], err: null })
			.mockResolvedValueOnce({ data: [], err: null });

		const keys = await getLogAttributeKeys(params as any);
		expect(keys.err).toBe("log keys failed");
		expect(keys.logAttributeKeys).toEqual([]);

		(dataCollector as jest.Mock).mockClear();
		await getLogByRowId("abc");
		expect((dataCollector as jest.Mock).mock.calls[0][0].query).toContain("= 0");

		(dataCollector as jest.Mock).mockClear();
		await getMetricDetail("cpu.usage");
		expect((dataCollector as jest.Mock).mock.calls[0][0].query).toContain(
			"MetricName = 'cpu.usage'"
		);
	});

	it("falls back to defaults when timeLimit and selectedConfig are missing", async () => {
		await getLogsConfig({} as any);

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).toContain("WHERE 1 = 1");
	});

	it("filters on a non-default environment", async () => {
		await getLogsConfig({
			...params,
			selectedConfig: { environments: ["production"] },
		} as any);

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).toContain(
			"ResourceAttributes['deployment.environment'] IN ('production')"
		);
	});

	it("does not filter when the only environment is the synthetic default", async () => {
		await getLogsConfig({
			...params,
			selectedConfig: { environments: ["default"] },
		} as any);

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).not.toContain("deployment.environment");
	});

	it("filters when multiple environments include default alongside others", async () => {
		await getLogsConfig({
			...params,
			selectedConfig: { environments: ["default", "staging"] },
		} as any);

		const query = (dataCollector as jest.Mock).mock.calls[0][0].query;
		expect(query).toContain(
			"ResourceAttributes['deployment.environment'] IN ('default', 'staging')"
		);
	});

	it("defaults attribute-key results to empty arrays when data is missing", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ err: null })
			.mockResolvedValueOnce({ err: null })
			.mockResolvedValueOnce({ err: null });

		const logKeys = await getLogAttributeKeys(params as any);
		expect(logKeys.logAttributeKeys).toEqual([]);
		expect(logKeys.resourceAttributeKeys).toEqual([]);
		expect(logKeys.scopeAttributeKeys).toEqual([]);

		(dataCollector as jest.Mock).mockClear();
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ err: null })
			.mockResolvedValueOnce({ err: null })
			.mockResolvedValueOnce({ err: null });

		const metricKeys = await getMetricAttributeKeys(params as any);
		expect(metricKeys.metricAttributeKeys).toEqual([]);
		expect(metricKeys.resourceAttributeKeys).toEqual([]);
		expect(metricKeys.scopeAttributeKeys).toEqual([]);
	});

	it("treats missing bucket counts as zero when totaling and finding the peak", async () => {
		(dataCollector as jest.Mock).mockResolvedValue({
			data: [{ label: "05/16 01:00" }],
			err: null,
		});

		const result = await getSignalSummary(params as any, "logs");

		expect(result.total).toBe(0);
		expect(result.peak).toBe(0);
	});

	it("defaults metric detail series and points to empty arrays when data is missing", async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ err: null })
			.mockResolvedValueOnce({ err: null });

		const result = await getMetricDetail("cpu.usage");

		expect(result.series).toEqual([]);
		expect(result.points).toEqual([]);
	});
});
