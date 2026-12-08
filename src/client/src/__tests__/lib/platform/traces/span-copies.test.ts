import {
	limitOneBySpanSql,
	spanCopyOrderSql,
	spanCopyRankSql,
	spanKeySql,
} from "@/lib/platform/traces/span-copies";
import { uniqueSpans } from "@/lib/platform/request/index";

jest.mock("@/lib/db-config", () => ({
	getDBConfigByIdForBackground: jest.fn(),
	getDBConfigByUser: jest.fn(),
}));
jest.mock("@/lib/platform/common", () => ({
	dataCollector: jest.fn(),
	connectorDataCollector: jest.fn(),
	intelligenceDataCollector: jest.fn(),
	OTEL_TRACES_TABLE_NAME: "otel_traces",
}));

describe("span copy SQL", () => {
	it("gives rows without a SpanId an identity of their own", () => {
		expect(spanKeySql()).toBe("if(empty(SpanId), toString(generateUUIDv4()), SpanId)");
		expect(limitOneBySpanSql("t")).toBe(
			"LIMIT 1 BY t.TraceId, if(empty(t.SpanId), toString(generateUUIDv4()), t.SpanId)"
		);
	});

	it("orders and ranks copies by the same precedence", () => {
		expect(spanCopyOrderSql()).toBe(
			"length(SpanAttributes) DESC, (StatusCode IN ('STATUS_CODE_ERROR', 'Error', 'ERROR')) DESC, Duration DESC, cityHash64(SpanAttributes, ResourceAttributes, StatusCode) DESC"
		);
		expect(spanCopyRankSql("t")).toBe(
			"tuple(length(t.SpanAttributes), t.StatusCode IN ('STATUS_CODE_ERROR', 'Error', 'ERROR'), t.Duration, cityHash64(t.SpanAttributes, t.ResourceAttributes, t.StatusCode))"
		);
	});
});

describe("uniqueSpans", () => {
	it("keeps every row without a SpanId", () => {
		const rows = [
			{ TraceId: "t", SpanId: "" },
			{ TraceId: "t", SpanId: "" },
			{ TraceId: "t", SpanId: "a" },
			{ TraceId: "t", SpanId: "a" },
		];
		expect(uniqueSpans(rows)).toHaveLength(3);
	});

	it("prefers the copy with messages, then the one with more attributes, in first-seen order", () => {
		const rows = [
			{ TraceId: "t", SpanId: "a", SpanAttributes: { x: "1", y: "2" } },
			{ TraceId: "t", SpanId: "b", SpanAttributes: {} },
			{ TraceId: "t", SpanId: "a", SpanAttributes: { "gen_ai.input.messages": "hi" } },
			{ TraceId: "t", SpanId: "b", SpanAttributes: { z: "1" } },
		];
		const result = uniqueSpans(rows);
		expect(result.map((r) => r.SpanId)).toEqual(["a", "b"]);
		expect(result[0].SpanAttributes).toEqual({ "gen_ai.input.messages": "hi" });
		expect(result[1].SpanAttributes).toEqual({ z: "1" });
	});

	it("returns the row untouched when a span has one copy", () => {
		const row = { TraceId: "t", SpanId: "a", SpanAttributes: { x: "1" } };
		expect(uniqueSpans([row])[0]).toBe(row);
	});
});
