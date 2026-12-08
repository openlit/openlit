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
		first_seen: "2026-12-08 10:00:00",
		last_seen: "2026-12-08 10:10:00",
		...overrides,
	};
}

function setup(opts: {
	sdkRows: Array<Record<string, unknown>>;
	ctrlRows?: Array<Record<string, unknown>>;
	splitServices?: Array<Record<string, unknown>>;
	supersededKeys?: string[];
	namedCounts?: Array<Record<string, unknown>>;
}): Harness {
	const harness: Harness = { inserted: [], queries: [] };
	mockedDC.mockImplementation(async (config: any, op?: string) => {
		if (op === "insert") {
			harness.inserted.push(...((config.values || []) as Array<Record<string, unknown>>));
			return { data: [] } as any;
		}
		const query = String(config?.query || "");
		harness.queries.push(query);
		if (query.includes("sdk_seen AS")) return { data: opts.sdkRows } as any;
		if (query.includes("openlit_controller_services")) {
			return { data: opts.ctrlRows || [] } as any;
		}
		if (query.includes("WHERE agent_name != ''")) {
			return { data: opts.splitServices || [] } as any;
		}
		if (query.includes("WHERE agent_name = ''")) {
			return {
				data: (opts.supersededKeys || []).map((agent_key) => ({ agent_key })),
			} as any;
		}
		if (query.includes("request_count_24h") && query.includes("UNION ALL")) {
			return { data: opts.namedCounts || [] } as any;
		}
		if (query.includes("request_count_24h") && opts.namedCounts) {
			return { data: opts.namedCounts } as any;
		}
		return { data: [] } as any;
	});
	return harness;
}

beforeEach(() => {
	process.env.OPENLIT_EDITION = "enterprise";
	mockedDC.mockReset();
	mockedDeriveSnapshot.mockClear();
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
});

describe("computeAgentKey", () => {
	it("is unchanged for service-level rows", () => {
		expect(computeAgentKey("default", "production", "support-bot", "")).toBe(
			computeAgentKey("default", "production", "support-bot")
		);
	});

	it("gives each named agent its own key", () => {
		const service = computeAgentKey("default", "production", "support-bot");
		const triage = computeAgentKey("default", "production", "support-bot", "triage");
		const writer = computeAgentKey("default", "production", "support-bot", "writer");
		expect(new Set([service, triage, writer]).size).toBe(3);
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
		// No split, so no summary lookups and no cleanup mutation.
		expect(h.queries.some((q) => q.includes("agent_name != ''"))).toBe(false);
		expect(h.queries.some((q) => q.includes("ALTER TABLE"))).toBe(
			// purgePlaceholderEnvironmentRows always runs one ALTER.
			true
		);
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

	it("splits a service running two named agents into two rows", async () => {
		const triageKey = computeAgentKey("default", "production", "support-bot", "triage");
		const writerKey = computeAgentKey("default", "production", "support-bot", "writer");
		const h = setup({
			sdkRows: [sdkRow({ agent_names: ["writer", "triage"] })],
			namedCounts: [
				{ agent_key: triageKey, request_count_24h: "7" },
				{ agent_key: writerKey, request_count_24h: "3" },
			],
		});

		await materializeAgents();

		const rows = [...h.inserted].sort((a, b) =>
			String(a.agent_name).localeCompare(String(b.agent_name))
		);
		expect(rows.map((r) => r.agent_name)).toEqual(["triage", "writer"]);
		expect(rows.map((r) => r.service_name)).toEqual(["support-bot", "support-bot"]);
		expect(rows[0].agent_key).toBe(triageKey);
		expect(rows[1].agent_key).toBe(writerKey);
		expect(rows[0].request_count_24h).toBe(7);
		expect(rows[1].request_count_24h).toBe(3);

		// Snapshots are derived per agent.
		const names = mockedDeriveSnapshot.mock.calls.map((c) => c[0].agentName).sort();
		expect(names).toEqual(["triage", "writer"]);

		// Named request counts are scoped by agent name through the trace.
		const countQuery = h.queries.find(
			(q) => q.includes("request_count_24h") && q.includes("UNION ALL")
		);
		expect(countQuery).toContain("SpanAttributes['gen_ai.agent.name'] = 'triage'");
		expect(countQuery).toContain("TraceId IN");
	});

	it("removes the superseded service-level row once a service is split", async () => {
		const serviceKey = computeAgentKey("default", "production", "support-bot");
		const h = setup({
			sdkRows: [sdkRow({ agent_names: ["writer", "triage"] })],
			supersededKeys: [serviceKey],
		});

		await materializeAgents();

		const lookup = h.queries.find((q) => q.includes("WHERE agent_name = ''"));
		expect(lookup).toContain("('support-bot', 'production', 'default')");
		const deletion = h.queries.find(
			(q) => q.includes("ALTER TABLE") && q.includes("agent_key IN")
		);
		expect(deletion).toContain(`'${serviceKey}'`);
	});

	it("keeps splitting a previously split service when only one agent is active", async () => {
		const h = setup({
			sdkRows: [sdkRow({ agent_names: ["triage"] })],
			splitServices: [
				{ service_name: "support-bot", environment: "production", cluster_id: "default" },
			],
		});

		await materializeAgents();

		expect(h.inserted).toHaveLength(1);
		expect(h.inserted[0].agent_name).toBe("triage");
		expect(h.inserted[0].agent_key).toBe(
			computeAgentKey("default", "production", "support-bot", "triage")
		);
	});

	it("attaches the controller to every agent row of a split service instead of adding a service row", async () => {
		const h = setup({
			sdkRows: [
				sdkRow({
					agent_names: ["triage", "writer"],
					workload_key: "docker:support-bot",
				}),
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
					llm_providers: ["openai"],
					first_seen: "2026-12-08 09:00:00",
					last_seen: "2026-12-08 10:10:00",
				},
			],
		});

		await materializeAgents();

		expect(h.inserted).toHaveLength(2);
		for (const row of h.inserted) {
			expect(row.source).toBe("both");
			expect(row.controller_service_id).toBe("ctrl-1");
			expect(row.agent_name).not.toBe("");
		}
	});

	it("scopes a forced refresh to the named agent", async () => {
		const h = setup({ sdkRows: [sdkRow({ agent_names: ["triage", "writer"] })] });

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
