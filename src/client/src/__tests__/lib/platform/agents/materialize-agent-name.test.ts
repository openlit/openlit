/**
 * One service running several named agents (`gen_ai.agent.name`) must show
 * one agents-hub row per agent. Services with no agent name, or only one,
 * keep their historical service-level row and agent_key.
 */

jest.mock("@/lib/platform/common", () => {
	const collector = jest.fn();
	return {
		dataCollector: collector,
		intelligenceDataCollector: collector,
		OTEL_TRACES_TABLE_NAME: "otel_traces",
	};
});
jest.mock("@/lib/platform/agents/cache", () => ({
	swr: jest.fn(<T,>(_k: string, _p: unknown, loader: () => Promise<T>) =>
		loader()
	),
	invalidate: jest.fn(),
	invalidatePrefix: jest.fn(),
	POLICY_LIST: {},
	POLICY_DETAIL: {},
	POLICY_VERSIONS: {},
	POLICY_TOOLS: {},
}));
jest.mock("@/lib/platform/agents/snapshot", () => ({
	deriveSnapshot: jest.fn().mockResolvedValue(null),
	upsertVersion: jest.fn(),
	getLatestVersionsBatch: jest.fn().mockResolvedValue(new Map()),
}));
jest.mock("@/lib/telemetry-source", () => ({
	isSignalServedByBuiltInClickHouse: jest.fn().mockResolvedValue(true),
	getTelemetryAdapterForDbConfig: jest
		.fn()
		.mockResolvedValue({ isBuiltIn: true, adapter: null }),
}));
jest.mock("@/lib/db-config", () => ({
	getDBConfigByIdInternal: jest
		.fn()
		.mockResolvedValue({ id: "db-1", projectId: "p1", environment: "production" }),
}));
jest.mock("@/lib/platform/coding-agents/source", () => ({
	resolveCodingAgentsClickHouseDbConfigId: jest.fn().mockResolvedValue("db-1"),
}));
jest.mock("@/lib/platform/connectors/datasource/clickhouse/direct-read", () => ({
	resolveTracesTableRef: jest.fn().mockResolvedValue("otel_traces"),
	queryConnectorTraces: jest.fn(),
}));

import { intelligenceDataCollector } from "@/lib/platform/common";
import { agentsLogger } from "@/lib/platform/agents/logger";
import { deriveSnapshot } from "@/lib/platform/agents/snapshot";
import {
	materializeAgents,
	resolveAgentNames,
} from "@/lib/platform/agents/materialize";
import { computeAgentKey } from "@/lib/platform/agents/agent-key";

const mockedDC = intelligenceDataCollector as jest.MockedFunction<
	typeof intelligenceDataCollector
>;
const mockedDeriveSnapshot = deriveSnapshot as jest.MockedFunction<
	typeof deriveSnapshot
>;

interface Harness {
	inserted: Array<Record<string, unknown>>;
	queries: string[];
}

function sdkRow(overrides: Record<string, unknown> = {}) {
	return {
		service_name: "support-bot",
		environment: "production",
		cluster_id: "default",
		workload_key: "",
		sdk_version: "1.40.0",
		sdk_language: "python",
		agent_names: [],
		agent_first_seen: [],
		agent_last_seen: [],
		agent_name_total: 0,
		first_seen: "2026-12-08 10:00:00",
		last_seen: "2026-12-08 10:10:00",
		...overrides,
	};
}

function twoAgents(overrides: Record<string, unknown> = {}) {
	return sdkRow({
		agent_names: ["triage", "writer"],
		agent_first_seen: ["2026-12-08 10:01:00", "2026-12-08 10:05:00"],
		agent_last_seen: ["2026-12-08 10:02:00", "2026-12-08 10:09:00"],
		agent_name_total: 2,
		...overrides,
	});
}

function clickhouseTime(msAgo: number) {
	return new Date(Date.now() - msAgo).toISOString().slice(0, 19).replace("T", " ");
}

type QueryResult = { data?: unknown; err?: unknown };

function setup(opts: {
	sdkRows: Array<Record<string, unknown>>;
	ctrlRows?: Array<Record<string, unknown>>;
	splitRows?: Array<Record<string, unknown>> | "error";
	supersededKeys?: string[];
	namedCounts?: Array<Record<string, unknown>> | "error";
	savedCounts?: Array<Record<string, unknown>>;
	insertResult?: QueryResult;
}): Harness {
	const harness: Harness = { inserted: [], queries: [] };
	mockedDC.mockImplementation(async (config: any, op?: string) => {
		if (op === "insert") {
			harness.inserted.push(...((config.values || []) as Array<Record<string, unknown>>));
			return (opts.insertResult || { data: [] }) as any;
		}
		const query = String(config?.query || "");
		harness.queries.push(query);
		if (query.includes("sdk_seen AS")) return { data: opts.sdkRows } as any;
		if (query.includes("openlit_controller_services")) {
			return { data: opts.ctrlRows || [] } as any;
		}
		if (query.includes("INNER JOIN")) {
			return {
				data: (opts.supersededKeys || []).map((agent_key) => ({ agent_key })),
			} as any;
		}
		if (query.includes("WHERE agent_name != ''")) {
			if (opts.splitRows === "error") return { err: "boom" } as any;
			return { data: opts.splitRows || [] } as any;
		}
		if (query.includes("ARRAY JOIN names AS agent_name")) {
			if (opts.namedCounts === "error") return { err: "boom" } as any;
			return { data: opts.namedCounts || [] } as any;
		}
		if (query.includes("request_count_24h") && query.includes("agent_key IN")) {
			return { data: opts.savedCounts || [] } as any;
		}
		return { data: [] } as any;
	});
	return harness;
}

function stored(agentName: string, overrides: Record<string, unknown> = {}) {
	return {
		service_name: "support-bot",
		environment: "production",
		cluster_id: "default",
		agent_name: agentName,
		agent_key: computeAgentKey("default", "production", "support-bot", agentName),
		workload_key: "",
		first_seen: "2026-12-01 10:00:00",
		last_seen: clickhouseTime(60 * 60 * 1000),
		...overrides,
	};
}

const byName = (rows: Array<Record<string, unknown>>) =>
	[...rows].sort((a, b) => String(a.agent_name).localeCompare(String(b.agent_name)));

beforeEach(() => {
	process.env.OPENLIT_EDITION = "enterprise";
	mockedDC.mockReset();
	mockedDeriveSnapshot.mockReset();
	mockedDeriveSnapshot.mockResolvedValue(null);
});

afterAll(() => {
	delete process.env.OPENLIT_EDITION;
});

describe("resolveAgentNames", () => {
	it("keeps one service-level row when there is no agent name", () => {
		expect(resolveAgentNames([], false)).toEqual([""]);
		expect(resolveAgentNames(undefined, false)).toEqual([""]);
	});

	it("keeps one service-level row for a single named agent", () => {
		expect(resolveAgentNames(["triage"], false)).toEqual([""]);
	});

	it("splits a service with two or more agent names, sorted and de-duplicated", () => {
		expect(resolveAgentNames(["writer", "triage", " writer ", ""], false)).toEqual([
			"triage",
			"writer",
		]);
	});

	it("keeps an already split service split when only one agent is active", () => {
		expect(resolveAgentNames(["triage"], true)).toEqual(["triage"]);
	});

	it("produces no rows for an already split service with no named activity", () => {
		expect(resolveAgentNames([], true)).toEqual([]);
	});
});

describe("computeAgentKey", () => {
	it("keeps the historical service-level formula", () => {
		// sha1("default|production|support-bot"), first 16 hex chars. Fixed so
		// a formula change can't silently move existing URLs and history.
		expect(computeAgentKey("default", "production", "support-bot")).toBe(
			"2d1e40f1a05a8eee"
		);
		expect(computeAgentKey("default", "production", "support-bot", "")).toBe(
			"2d1e40f1a05a8eee"
		);
		expect(computeAgentKey("default", "production", "support-bot", "  ")).toBe(
			"2d1e40f1a05a8eee"
		);
	});

	it("gives each named agent its own key", () => {
		const service = computeAgentKey("default", "production", "support-bot");
		const triage = computeAgentKey("default", "production", "support-bot", "triage");
		const writer = computeAgentKey("default", "production", "support-bot", "writer");
		expect(new Set([service, triage, writer]).size).toBe(3);
	});

	it("never collides when names contain the old delimiter", () => {
		expect(computeAgentKey("default", "production", "svc|a", "b")).not.toBe(
			computeAgentKey("default", "production", "svc", "a|b")
		);
		// A named agent and a legacy service whose name ends in `|<agent>`.
		expect(computeAgentKey("default", "production", "support-bot", "triage")).not.toBe(
			computeAgentKey("default", "production", "support-bot|triage")
		);
	});

	it("trims agent names so padded telemetry maps to the same agent", () => {
		expect(computeAgentKey("default", "production", "support-bot", " triage ")).toBe(
			computeAgentKey("default", "production", "support-bot", "triage")
		);
	});
});

describe("materializeAgents — agent name grouping", () => {
	it("writes one service-level row when spans carry no agent name (unchanged behaviour)", async () => {
		const h = setup({ sdkRows: [sdkRow()] });

		await materializeAgents();

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0].agent_key).toBe(
			computeAgentKey("default", "production", "support-bot")
		);
		expect(h.inserted[0].agent_name).toBe("");
		expect(
			h.queries.some((q) => q.includes("ALTER TABLE") && q.includes("agent_key IN"))
		).toBe(false);
	});

	it("keeps the service-level row for a single named agent", async () => {
		const h = setup({ sdkRows: [sdkRow({ agent_names: ["triage"] })] });

		await materializeAgents();

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0].agent_name).toBe("");
		expect(h.inserted[0].agent_key).toBe(
			computeAgentKey("default", "production", "support-bot")
		);
	});

	it("discovers names per trace with a deterministic cap", async () => {
		const h = setup({ sdkRows: [sdkRow()] });

		await materializeAgents();

		const discovery = h.queries.find((q) => q.includes("sdk_seen AS"))!;
		expect(discovery).toContain("named_traces AS");
		expect(discovery).toContain("trimBoth(SpanAttributes['gen_ai.agent.name'])");
		expect(discovery).toContain("arraySort");
		expect(discovery).toContain("-toInt64(x.2), x.1");
	});

	it("warns when a service reports more names than the cap", async () => {
		const warn = jest.spyOn(agentsLogger, "warn").mockImplementation(() => undefined);
		setup({ sdkRows: [twoAgents({ agent_name_total: 75 })] });

		await materializeAgents();

		expect(warn).toHaveBeenCalledWith(
			"materializer_agent_name_cap_exceeded",
			expect.objectContaining({ agentNameCount: 75 })
		);
		warn.mockRestore();
	});

	it("splits a service running two named agents, each with its own activity and count", async () => {
		const triageKey = computeAgentKey("default", "production", "support-bot", "triage");
		const writerKey = computeAgentKey("default", "production", "support-bot", "writer");
		const h = setup({
			sdkRows: [twoAgents()],
			namedCounts: [
				{ service_name: "support-bot", environment: "production", cluster_id: "default", agent_name: "triage", request_count_24h: "7" },
				{ service_name: "support-bot", environment: "production", cluster_id: "default", agent_name: "writer", request_count_24h: "3" },
				// A raw label that folds into the same deployment adds up.
				{ service_name: "support-bot", environment: "production", cluster_id: "default", agent_name: "writer", request_count_24h: "2" },
			],
		});

		await materializeAgents();

		const rows = byName(h.inserted);
		expect(rows.map((r) => r.agent_name)).toEqual(["triage", "writer"]);
		expect(rows[0].agent_key).toBe(triageKey);
		expect(rows[1].agent_key).toBe(writerKey);
		expect(rows[0].request_count_24h).toBe(7);
		expect(rows[1].request_count_24h).toBe(5);
		expect(rows[0].first_seen).toBe("2026-12-08 10:01:00");
		expect(rows[0].last_seen).toBe("2026-12-08 10:02:00");
		expect(rows[1].first_seen).toBe("2026-12-08 10:05:00");
		expect(rows[1].last_seen).toBe("2026-12-08 10:09:00");

		const names = mockedDeriveSnapshot.mock.calls.map((c) => c[0].agentName).sort();
		expect(names).toEqual(["triage", "writer"]);

		// One grouped count query, not one branch per agent.
		const countQuery = h.queries.find((q) => q.includes("ARRAY JOIN names AS agent_name"))!;
		expect(countQuery).not.toContain("UNION ALL");
		expect(countQuery).toContain("GROUP BY service_name, environment, cluster_id, TraceId");
	});

	it("keeps the saved count when the count query fails", async () => {
		const triageKey = computeAgentKey("default", "production", "support-bot", "triage");
		const h = setup({
			sdkRows: [twoAgents()],
			namedCounts: "error",
			savedCounts: [{ agent_key: triageKey, request_count_24h: "41" }],
		});

		await materializeAgents();

		const rows = byName(h.inserted);
		expect(rows[0].request_count_24h).toBe(41);
		expect(rows[1].request_count_24h).toBe(0);
	});

	it("removes superseded service-level rows after the named rows are written", async () => {
		const serviceKey = computeAgentKey("default", "production", "support-bot");
		const h = setup({ sdkRows: [twoAgents()], supersededKeys: [serviceKey] });

		await materializeAgents();

		const lookup = h.queries.find((q) => q.includes("INNER JOIN"))!;
		// Matches by deployment and by the controller's workload alias.
		expect(lookup).toContain("s.service_name = n.service_name");
		expect(lookup).toContain("s.workload_key = n.workload_key");
		const deletion = h.queries.find(
			(q) => q.includes("ALTER TABLE") && q.includes("agent_key IN")
		)!;
		expect(deletion).toContain(`'${serviceKey}'`);
		expect(deletion).toContain("agent_name = ''");
	});

	it("removes a service-level row a stale run writes after the service was split", async () => {
		// An older run saw the service before it split and still writes the
		// service-level row. Its own purge reads the split from the summary
		// table (where the newer run's named rows already are) and removes it.
		const serviceKey = computeAgentKey("default", "production", "support-bot");
		const h = setup({
			sdkRows: [
				sdkRow({
					agent_names: ["triage"],
					agent_first_seen: ["2026-12-08 10:01:00"],
					agent_last_seen: ["2026-12-08 10:02:00"],
					agent_name_total: 1,
				}),
			],
			supersededKeys: [serviceKey],
		});

		await materializeAgents();

		expect(h.inserted.map((r) => r.agent_key)).toEqual([serviceKey]);
		const deletion = h.queries.find(
			(q) => q.includes("ALTER TABLE") && q.includes("agent_key IN")
		);
		expect(deletion).toContain(`'${serviceKey}'`);
	});

	it("does not remove the service-level row when the insert fails", async () => {
		const h = setup({
			sdkRows: [twoAgents()],
			supersededKeys: ["k"],
			insertResult: { err: "insert failed" },
		});

		await materializeAgents();

		expect(h.queries.some((q) => q.includes("INNER JOIN"))).toBe(false);
		expect(
			h.queries.some((q) => q.includes("ALTER TABLE") && q.includes("agent_key IN"))
		).toBe(false);
	});

	it("keeps the service-level row of a split service whose agent failed this tick", async () => {
		mockedDeriveSnapshot.mockImplementation(async (params) => {
			if (params.agentName === "writer") throw new Error("boom");
			return null;
		});
		const h = setup({ sdkRows: [twoAgents()], supersededKeys: [] });

		await materializeAgents();

		expect(h.inserted.map((r) => r.agent_name)).toEqual(["triage"]);
		const lookup = h.queries.find((q) => q.includes("INNER JOIN"))!;
		expect(lookup).toContain(
			"NOT IN (('support-bot', 'production', 'default'))"
		);
	});

	it("keeps splitting a previously split service when only one agent is active", async () => {
		const h = setup({
			sdkRows: [sdkRow({ agent_names: ["triage"], agent_first_seen: ["2026-12-08 10:01:00"], agent_last_seen: ["2026-12-08 10:02:00"] })],
			splitRows: [stored("triage")],
		});

		await materializeAgents();

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0].agent_name).toBe("triage");
		expect(h.inserted[0].agent_key).toBe(
			computeAgentKey("default", "production", "support-bot", "triage")
		);
	});

	it("does not fold a split service back into one row when no agent is named", async () => {
		const h = setup({
			sdkRows: [sdkRow({ workload_key: "docker:support-bot" })],
			splitRows: [
				stored("triage", { last_seen: "2026-11-01 00:00:00", workload_key: "docker:support-bot" }),
				stored("writer", { last_seen: "2026-11-01 00:00:00", workload_key: "docker:support-bot" }),
			],
			ctrlRows: [
				{
					id: "ctrl-1",
					controller_instance_id: "inst-1",
					cluster_id: "default",
					service_name: "support-bot",
					workload_key: "docker:support-bot",
					instrumentation_status: "instrumented",
					resource_attributes: { "deployment.environment": "production" },
					llm_providers: [],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 10:10:00",
				},
			],
		});

		await materializeAgents();

		expect(h.inserted).toHaveLength(0);
	});

	it("copies the controller's fields onto quiet named rows without rewriting them", async () => {
		const h = setup({
			sdkRows: [],
			splitRows: [
				stored("triage", { last_seen: "2026-11-01 00:00:00", workload_key: "docker:support-bot" }),
				stored("writer", { last_seen: "2026-11-01 00:00:00", workload_key: "docker:support-bot" }),
			],
			ctrlRows: [
				{
					id: "ctrl-2",
					controller_instance_id: "inst-7",
					cluster_id: "default",
					service_name: "support-bot",
					workload_key: "docker:support-bot",
					instrumentation_status: "instrumented",
					language_runtime: "python3.12",
					resource_attributes: { "deployment.environment": "production" },
					llm_providers: [],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 10:10:00",
				},
			],
		});

		await materializeAgents();

		expect(h.inserted).toHaveLength(0);
		const refresh = h.queries.filter((q) => q.includes("SELECT * REPLACE"));
		expect(refresh).toHaveLength(1);
		expect(refresh[0]).toContain("INSERT INTO openlit_agents_summary");
		expect(refresh[0]).toContain("FROM openlit_agents_summary FINAL");
		expect(refresh[0]).toContain(
			`agent_key IN ('${computeAgentKey("default", "production", "support-bot", "triage")}', '${computeAgentKey("default", "production", "support-bot", "writer")}')`
		);
		expect(refresh[0]).toContain("'both' AS source");
		expect(refresh[0]).toContain("'ctrl-2' AS controller_service_id");
		expect(refresh[0]).toContain("'inst-7' AS controller_instance_id");
		expect(refresh[0]).toContain("'instrumented' AS instrumentation_status");
		expect(refresh[0]).toContain("'python3.12'");
		// Only rows whose controller fields changed are rewritten, and a named
		// row keeps its own activity window.
		expect(refresh[0]).toContain("controller_instance_id != 'inst-7'");
		expect(refresh[0]).not.toMatch(/AS (first_seen|last_seen)/);
	});

	it("refreshes only the named rows this tick does not rewrite", async () => {
		const h = setup({
			sdkRows: [sdkRow({
				workload_key: "docker:support-bot",
				agent_names: ["triage"],
				agent_first_seen: ["2026-12-08 10:01:00"],
				agent_last_seen: ["2026-12-08 10:02:00"],
			})],
			splitRows: [
				stored("triage", { workload_key: "docker:support-bot" }),
				stored("archived", { last_seen: "2026-11-01 00:00:00", workload_key: "docker:support-bot" }),
			],
			ctrlRows: [
				{
					id: "ctrl-1",
					controller_instance_id: "inst-1",
					cluster_id: "default",
					service_name: "support-bot",
					workload_key: "docker:support-bot",
					instrumentation_status: "instrumented",
					resource_attributes: { "deployment.environment": "production" },
					llm_providers: [],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 10:10:00",
				},
			],
		});

		await materializeAgents();

		expect(h.inserted.map((r) => r.agent_name)).toEqual(["triage"]);
		expect(h.inserted[0].controller_service_id).toBe("ctrl-1");
		const refresh = h.queries.filter((q) => q.includes("SELECT * REPLACE"));
		expect(refresh).toHaveLength(1);
		expect(refresh[0]).toContain(
			`agent_key IN ('${computeAgentKey("default", "production", "support-bot", "archived")}')`
		);
	});

	it("keeps the saved instrumentation status when the controller reports an unknown one", async () => {
		const h = setup({
			sdkRows: [],
			splitRows: [stored("triage", { last_seen: "2026-11-01 00:00:00" })],
			ctrlRows: [
				{
					id: "ctrl-1",
					controller_instance_id: "inst-1",
					cluster_id: "default",
					service_name: "support-bot",
					workload_key: "",
					instrumentation_status: "x'); DROP TABLE t; --",
					resource_attributes: { "deployment.environment": "production" },
					llm_providers: [],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 10:10:00",
				},
			],
		});

		await materializeAgents();

		const refresh = h.queries.find((q) => q.includes("SELECT * REPLACE")) || "";
		expect(refresh).toContain("instrumentation_status AS instrumentation_status");
		expect(refresh).not.toContain("DROP TABLE");
	});

	it("logs and carries on when the quiet-row refresh fails", async () => {
		const error = jest.spyOn(agentsLogger, "error").mockImplementation(() => undefined);
		const h = setup({
			sdkRows: [],
			splitRows: [stored("triage", { last_seen: "2026-11-01 00:00:00" })],
			ctrlRows: [
				{
					id: "ctrl-1",
					controller_instance_id: "inst-1",
					cluster_id: "default",
					service_name: "support-bot",
					workload_key: "",
					instrumentation_status: "discovered",
					resource_attributes: { "deployment.environment": "production" },
					llm_providers: [],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 10:10:00",
				},
			],
		});
		const base = mockedDC.getMockImplementation()!;
		mockedDC.mockImplementation(async (config: any, op?: any) =>
			String(config?.query || "").includes("SELECT * REPLACE")
				? ({ err: "boom" } as any)
				: base(config, op)
		);

		await expect(materializeAgents()).resolves.toBeDefined();
		expect(error).toHaveBeenCalledWith(
			"materializer_quiet_named_controller_refresh_failed",
			expect.objectContaining({ err: "boom" })
		);
		expect(h.inserted).toHaveLength(0);
		error.mockRestore();
	});

	it("refreshes a quiet named agent for a day so its count decays", async () => {
		const recent = clickhouseTime(2 * 60 * 60 * 1000);
		const h = setup({
			sdkRows: [sdkRow({ agent_names: ["triage"], agent_first_seen: ["2026-12-08 10:01:00"], agent_last_seen: ["2026-12-08 10:02:00"] })],
			splitRows: [
				stored("triage"),
				stored("writer", { last_seen: recent }),
				stored("archived", { last_seen: "2026-11-01 00:00:00" }),
			],
		});

		await materializeAgents();

		const rows = byName(h.inserted);
		expect(rows.map((r) => r.agent_name)).toEqual(["triage", "writer"]);
		// The quiet agent keeps its own saved activity window.
		expect(rows[1].first_seen).toBe("2026-12-01 10:00:00");
		expect(String(rows[1].last_seen).startsWith(recent)).toBe(true);
		expect(rows[1].request_count_24h).toBe(0);
	});

	it("leaves a single-name service alone when split state can't be read", async () => {
		const h = setup({
			sdkRows: [
				sdkRow({ agent_names: ["triage"] }),
				sdkRow({ service_name: "plain-svc" }),
			],
			splitRows: "error",
		});

		await materializeAgents();

		expect(h.inserted.map((r) => r.service_name)).toEqual(["plain-svc"]);
	});

	it("attaches the controller to every agent row but keeps each agent's own activity", async () => {
		const h = setup({
			sdkRows: [twoAgents({ workload_key: "docker:support-bot" })],
			ctrlRows: [
				{
					id: "ctrl-1",
					controller_instance_id: "inst-1",
					cluster_id: "default",
					service_name: "support-bot",
					workload_key: "docker:support-bot",
					instrumentation_status: "instrumented",
					resource_attributes: { "deployment.environment": "production" },
					llm_providers: ["openai"],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 11:00:00",
				},
			],
		});

		await materializeAgents();

		const rows = byName(h.inserted);
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.source).toBe("both");
			expect(row.controller_service_id).toBe("ctrl-1");
		}
		expect(rows[0].last_seen).toBe("2026-12-08 10:02:00");
		expect(rows[1].first_seen).toBe("2026-12-08 10:05:00");
	});

	it("scopes a forced refresh to the named agent", async () => {
		const h = setup({ sdkRows: [twoAgents()] });

		await materializeAgents({
			scope: {
				serviceName: "support-bot",
				environment: "production",
				clusterId: "default",
				agentName: "writer",
			},
		});

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0].agent_name).toBe("writer");
	});
});
