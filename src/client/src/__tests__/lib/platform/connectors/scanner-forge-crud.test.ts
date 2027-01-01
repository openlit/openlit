type Row = {
	id: string;
	category: string;
	type: string;
	name: string;
	environment: string;
	organisationId: string;
	projectId: string;
	settings: string;
	secretRef: string | null;
	status: string;
	metadata: string;
	createdAt: Date;
	updatedAt: Date;
};

const rows = new Map<string, Row>();
const mockGetCurrentProjectForOrganisation = jest.fn();
const mockAdapter = {
	type: "trustabl",
	capabilities: jest.fn((): { install: boolean; scan: boolean; listFindings: boolean; forge?: boolean } => ({
		install: true,
		scan: true,
		listFindings: true,
		forge: true,
	})),
	healthCheck: jest.fn(),
	ensureRuntime: jest.fn(),
	scan: jest.fn(),
	forge: jest.fn(),
	checkForge: jest.fn(),
	forgeSchema: jest.fn(),
	resolveForgePolicies: jest.fn(),
};

function matches(row: Row, where: Record<string, unknown> = {}): boolean {
	return Object.entries(where).every(([key, value]) => (row as Record<string, unknown>)[key] === value);
}

jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		connectorInstance: {
			findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
				Array.from(rows.values()).find((row) => matches(row, where)) || null
			),
			findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
				Array.from(rows.values()).filter((row) => matches(row, where))
			),
			update: jest.fn(async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
				const next = { ...(rows.get(where.id) as Row), ...data };
				rows.set(where.id, next);
				return next;
			}),
			updateMany: jest.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
				const targets = Array.from(rows.values()).filter((row) => matches(row, where));
				for (const row of targets) rows.set(row.id, { ...row, ...data });
				return { count: targets.length };
			}),
		},
	},
}));

jest.mock("@/lib/organisation", () => ({
	getCurrentOrganisation: jest.fn(async () => ({ id: "org-1" })),
	getCurrentProjectForOrganisation: (...a: unknown[]) => mockGetCurrentProjectForOrganisation(...a),
}));

jest.mock("@/lib/project-environment", () => ({ createProjectEnvironment: jest.fn() }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => ({ get: () => null })) }));
jest.mock("@/lib/access/connector-entitlement", () => ({ assertPremiumConnectorAllowed: jest.fn() }));
jest.mock("@/lib/platform/connectors/scanner/bootstrap", () => ({
	ensureScannerAdaptersRegistered: jest.fn(),
}));
jest.mock("@/lib/platform/connectors/scanner/registry", () => ({
	hasScannerAdapterFactory: jest.fn(() => true),
	getScannerTypeDescriptor: jest.fn(() => ({
		type: "trustabl",
		capabilities: { install: true, scan: true, listFindings: true, forge: true },
	})),
	createScannerAdapter: jest.fn(() => mockAdapter),
	listScannerTypeDescriptors: jest.fn(() => []),
}));
// Only the checkForge mock below probes the runtime; forge-crud itself never does.
jest.mock("@/lib/platform/connectors/scanner/runtime", () => ({
	probeTrustablRuntime: jest.fn(async () => ({ installed: true })),
}));
jest.mock("@/lib/platform/connectors/datasource/http/secret", () => ({
	invalidateSourceSecretCache: jest.fn(),
}));

import { listScannerConnectors } from "@/lib/platform/connectors/scanner/crud";
import {
	checkScannerForgeRun,
	getScannerForgeRun,
	runScannerForge,
} from "@/lib/platform/connectors/scanner/forge-crud";
import { __resetForgeCheckCacheForTests } from "@/lib/platform/connectors/scanner/forge-check-cache";
import { ScannerForgeRunError } from "@/lib/platform/connectors/scanner/forge-runs";
import { probeTrustablRuntime } from "@/lib/platform/connectors/scanner/runtime";
import prisma from "@/lib/prisma";
import {
	UnsupportedScannerCapabilityError,
	type ScannerForgeAdapterInput,
	type ScannerForgePolicyRequest,
	type ScannerForgeRun,
} from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_CONNECTOR_NOT_FOUND,
	SCANNER_FORGE_EXTRAS_INVALID,
	SCANNER_FORGE_POLICIES_REQUIRED,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NO_CONTENT,
	SCANNER_FORGE_RUN_NOT_FOUND,
	SCANNER_FORGE_RUNNING,
	SCANNER_FORGE_UNSUPPORTED,
	SCANNER_METADATA_CONFLICT,
} from "@/constants/messages/en";

const TARGET = "https://github.com/acme/agent";
const SCAN_JOB = {
	id: "job:scan1",
	status: "succeeded",
	target: TARGET,
	startedAt: "2026-11-09T10:45:45.000Z",
	report: { sdks: ["claude_agent_sdk"], mcpCount: 1 },
	findings: [],
};

const SCAN_SOURCE = { kind: "scan" as const, jobId: SCAN_JOB.id, scannedAt: SCAN_JOB.startedAt };

function seed(metadata: Record<string, unknown> = { category: "scanner", jobs: [SCAN_JOB] }) {
	rows.set("scanner:abc", {
		id: "scanner:abc",
		category: "scanner",
		type: "trustabl",
		name: "Prod scan",
		environment: "production",
		organisationId: "org-1",
		projectId: "proj-1",
		settings: JSON.stringify({ target: TARGET }),
		secretRef: null,
		status: "active",
		metadata: JSON.stringify(metadata),
		createdAt: new Date(),
		updatedAt: new Date(),
	});
}

function stored(): Record<string, unknown> {
	return JSON.parse((rows.get("scanner:abc") as Row).metadata);
}

function succeeded(input: ScannerForgeAdapterInput): ScannerForgeRun {
	return {
		id: "forge:adapter",
		status: "succeeded",
		target: input.target,
		policies: input.policies,
		policySource: input.policySource,
		fileName: input.fileName,
		startedAt: new Date().toISOString(),
		content: "# Trustabl",
		summary: {
			ruleCount: 1,
			severityCounts: { critical: 0, high: 1, medium: 0, low: 0 },
			sections: [],
			lineCount: 1,
			byteLength: 10,
		},
	};
}

beforeEach(() => {
	rows.clear();
	jest.clearAllMocks();
	__resetForgeCheckCacheForTests();
	mockGetCurrentProjectForOrganisation.mockResolvedValue({ id: "proj-1" });
	mockAdapter.forge.mockImplementation(async (input: ScannerForgeAdapterInput) => succeeded(input));
	mockAdapter.forgeSchema.mockResolvedValue(undefined);
	mockAdapter.resolveForgePolicies.mockImplementation(async (request: ScannerForgePolicyRequest) =>
		request.policies.length
			? { policies: request.policies, source: { kind: "manual" } }
			: { policies: ["claude_sdk", "mcp"], source: SCAN_SOURCE }
	);
	mockAdapter.capabilities.mockImplementation(() => ({
		install: true,
		scan: true,
		listFindings: true,
		forge: true,
	}));
});

describe("runScannerForge", () => {
	it("refuses forge when the capability flag is absent even if the method exists", async () => {
		seed();
		mockAdapter.capabilities.mockImplementation(() => ({ install: true, scan: true, listFindings: true }));
		const before = (rows.get("scanner:abc") as Row).metadata;
		const error = await runScannerForge("scanner:abc", {}).catch((err) => err);
		expect(error).toBeInstanceOf(UnsupportedScannerCapabilityError);
		expect(error).toMatchObject({
			sourceType: "trustabl",
			capability: "forge",
			message: SCANNER_FORGE_UNSUPPORTED,
		});
		expect(mockAdapter.forge).not.toHaveBeenCalled();
		expect((rows.get("scanner:abc") as Row).metadata).toBe(before);
		expect(prisma.connectorInstance.update).not.toHaveBeenCalled();
		expect(prisma.connectorInstance.updateMany).not.toHaveBeenCalled();
	});

	it("refuses forge when the adapter cannot resolve policies", async () => {
		seed();
		const resolve = mockAdapter.resolveForgePolicies;
		(mockAdapter as Partial<typeof mockAdapter>).resolveForgePolicies = undefined;
		try {
			const error = await runScannerForge("scanner:abc", { policies: ["mcp"] }).catch((err) => err);
			expect(error).toBeInstanceOf(UnsupportedScannerCapabilityError);
			expect(error).toMatchObject({ capability: "forge", message: SCANNER_FORGE_UNSUPPORTED });
		} finally {
			mockAdapter.resolveForgePolicies = resolve;
		}
		expect(mockAdapter.forge).not.toHaveBeenCalled();
		expect(prisma.connectorInstance.update).not.toHaveBeenCalled();
		expect(prisma.connectorInstance.updateMany).not.toHaveBeenCalled();
	});

	it("refuses forge when the adapter has no forge schema", async () => {
		seed();
		const schema = mockAdapter.forgeSchema;
		(mockAdapter as Partial<typeof mockAdapter>).forgeSchema = undefined;
		try {
			const error = await runScannerForge("scanner:abc", { policies: ["mcp"] }).catch((err) => err);
			expect(error).toBeInstanceOf(UnsupportedScannerCapabilityError);
		} finally {
			mockAdapter.forgeSchema = schema;
		}
		expect(mockAdapter.forge).not.toHaveBeenCalled();
		expect(prisma.connectorInstance.updateMany).not.toHaveBeenCalled();
	});

	it("resolves policies through the adapter", async () => {
		seed();
		const result = await runScannerForge("scanner:abc", {});
		expect(mockAdapter.resolveForgePolicies).toHaveBeenCalledWith({
			jobs: [SCAN_JOB],
			target: TARGET,
			policies: [],
			sourceJobId: undefined,
		});
		// The schema is only read to check extras.
		expect(mockAdapter.forgeSchema).not.toHaveBeenCalled();
		const input = mockAdapter.forge.mock.calls[0][0] as ScannerForgeAdapterInput;
		expect(input).toMatchObject({
			target: TARGET,
			policies: ["claude_sdk", "mcp"],
			fileName: "SKILL.md",
			policySource: SCAN_SOURCE,
		});
		expect(result.run.status).toBe("succeeded");
		expect(result.run.id).toMatch(/^forge:/);
		expect(result.run).not.toHaveProperty("content");
		const runs = stored().forgeRuns as ScannerForgeRun[];
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({ id: result.run.id, content: "# Trustabl", policySource: SCAN_SOURCE });
		expect(stored().jobs).toHaveLength(1);
	});

	it("passes explicit policies and the source scan to the adapter", async () => {
		seed();
		mockAdapter.resolveForgePolicies.mockResolvedValue({ policies: ["openai_sdk"], source: SCAN_SOURCE });
		await runScannerForge("scanner:abc", {
			policies: ["openai_sdk"],
			sourceJobId: "job:scan1",
			fileName: "pre-coding.md",
			rulesRef: "v1",
		});
		expect(mockAdapter.resolveForgePolicies).toHaveBeenCalledWith({
			jobs: [SCAN_JOB],
			target: TARGET,
			policies: ["openai_sdk"],
			sourceJobId: "job:scan1",
		});
		expect(mockAdapter.forge.mock.calls[0][0]).toMatchObject({
			policies: ["openai_sdk"],
			fileName: "pre-coding.md",
			rulesRef: "v1",
			policySource: SCAN_SOURCE,
		});
	});

	it("requires policies when the adapter resolves none", async () => {
		seed({ jobs: [] });
		mockAdapter.resolveForgePolicies.mockResolvedValue({ policies: [], source: { kind: "manual" } });
		await expect(runScannerForge("scanner:abc", {})).rejects.toThrow(SCANNER_FORGE_POLICIES_REQUIRED);
		expect(mockAdapter.forge).not.toHaveBeenCalled();
		expect(stored().forgeRuns).toBeUndefined();
	});

	it("checks extras against the adapter's forge schema", async () => {
		seed();
		mockAdapter.forgeSchema.mockResolvedValue({
			flags: [{ flag: "some-flag", key: "someFlag", kind: "string", group: "scan", help: "" }],
			policies: ["mcp"],
		});
		await runScannerForge("scanner:abc", { policies: ["mcp"], extras: { someFlag: "x" } });
		expect(mockAdapter.forgeSchema).toHaveBeenCalledTimes(1);
		expect(mockAdapter.forge.mock.calls[0][0]).toMatchObject({ extras: { someFlag: "x" } });
	});

	it("does not save unknown keys to connector metadata", async () => {
		seed();
		const updateMany = prisma.connectorInstance.updateMany as jest.Mock;
		await expect(
			runScannerForge("scanner:abc", { policies: ["mcp"], extras: { bogus: true } })
		).rejects.toThrow(SCANNER_FORGE_EXTRAS_INVALID);
		expect(mockAdapter.forge).not.toHaveBeenCalled();
		expect(updateMany).not.toHaveBeenCalled();
		expect(stored().forgeRuns).toBeUndefined();
		expect(JSON.stringify(stored())).not.toContain("bogus");
	});

	it("passes a known fallback extra to the adapter", async () => {
		seed();
		await runScannerForge("scanner:abc", { policies: ["mcp"], extras: { rulesRef: "v1" } });
		expect(mockAdapter.forge.mock.calls[0][0]).toMatchObject({ extras: { rulesRef: "v1" } });
	});

	it("refuses a second forge while one is running", async () => {
		seed({
			jobs: [],
			forgeRuns: [
				{
					id: "forge:busy",
					status: "running",
					target: TARGET,
					policies: ["mcp"],
					policySource: { kind: "manual" },
					fileName: "SKILL.md",
					startedAt: new Date().toISOString(),
				},
			],
		});
		await expect(runScannerForge("scanner:abc", { policies: ["mcp"] })).rejects.toThrow(
			SCANNER_FORGE_RUNNING
		);
	});

	it("records a failed run when the adapter throws", async () => {
		seed();
		mockAdapter.forge.mockRejectedValue(new Error("boom"));
		const error = await runScannerForge("scanner:abc", {}).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ScannerForgeRunError);
		expect((error as Error).message).toBe("boom");
		const runs = stored().forgeRuns as ScannerForgeRun[];
		expect(runs[0]).toMatchObject({ status: "failed", error: "boom" });
		expect((error as ScannerForgeRunError).run).toMatchObject({ id: runs[0].id, status: "failed" });
	});

	it("does not record a generated skill as failed when saving it fails", async () => {
		seed();
		const updateMany = prisma.connectorInstance.updateMany as jest.Mock;
		// The success write loses every retry; the next write would go through.
		mockAdapter.forge.mockImplementation(async (input: ScannerForgeAdapterInput) => {
			for (let i = 0; i < 5; i++) updateMany.mockResolvedValueOnce({ count: 0 });
			return succeeded(input);
		});
		await expect(runScannerForge("scanner:abc", {})).rejects.toThrow(SCANNER_METADATA_CONFLICT);
		const runs = stored().forgeRuns as ScannerForgeRun[];
		expect(runs[0].status).not.toBe("failed");
	});

	it("does not reach connectors in another project", async () => {
		seed();
		mockGetCurrentProjectForOrganisation.mockResolvedValue({ id: "proj-2" });
		await expect(runScannerForge("scanner:abc", {})).rejects.toThrow(SCANNER_CONNECTOR_NOT_FOUND);
	});
});

describe("forge run reads", () => {
	beforeEach(() => {
		seed({
			jobs: [],
			forgeRuns: [
				{ ...succeeded({ target: TARGET, policies: ["mcp"], fileName: "SKILL.md", policySource: { kind: "manual" } }), id: "forge:ok", rulesRef: "v1" },
				{
					id: "forge:failed",
					status: "failed",
					target: TARGET,
					policies: ["mcp"],
					policySource: { kind: "manual" },
					fileName: "SKILL.md",
					startedAt: new Date().toISOString(),
					error: "bad",
				},
			],
		});
	});

	it("lists connectors with forge summaries but no content", async () => {
		const [connector] = await listScannerConnectors("production");
		expect(connector.forgeRuns.map((item) => item.id)).toEqual(["forge:ok", "forge:failed"]);
		expect(connector.forgeRuns[0]).not.toHaveProperty("content");
		expect(connector.metadata).not.toContain("forgeRuns");
		expect(connector.capabilities?.forge).toBe(true);
	});

	it("lists connectors without forge history", async () => {
		seed({ jobs: [] });
		const [connector] = await listScannerConnectors("production");
		expect(connector.forgeRuns).toEqual([]);
	});

	it("returns one run with its content", async () => {
		await expect(getScannerForgeRun("scanner:abc", "forge:ok")).resolves.toMatchObject({
			id: "forge:ok",
			content: "# Trustabl",
		});
		await expect(getScannerForgeRun("scanner:abc", "forge:nope")).rejects.toThrow(
			SCANNER_FORGE_RUN_NOT_FOUND
		);
		await expect(getScannerForgeRun("scanner:abc", "../etc")).rejects.toThrow(
			SCANNER_FORGE_RUN_ID_INVALID
		);
	});

	it("does not return a run from a connector in another environment", async () => {
		(rows.get("scanner:abc") as Row).environment = "staging";
		await expect(getScannerForgeRun("scanner:abc", "forge:ok")).rejects.toThrow(
			SCANNER_CONNECTOR_NOT_FOUND
		);
		await expect(checkScannerForgeRun("scanner:abc", "forge:ok")).rejects.toThrow(
			SCANNER_CONNECTOR_NOT_FOUND
		);
		expect(mockAdapter.checkForge).not.toHaveBeenCalled();
	});

	it("checks a run against the current rules", async () => {
		mockAdapter.checkForge.mockResolvedValue({ status: "stale", message: "outdated", checkedAt: "now" });
		await expect(checkScannerForgeRun("scanner:abc", "forge:ok")).resolves.toMatchObject({
			status: "stale",
		});
		expect(mockAdapter.checkForge).toHaveBeenCalledWith("# Trustabl", "v1");
		await expect(checkScannerForgeRun("scanner:abc", "forge:failed")).rejects.toThrow(
			SCANNER_FORGE_RUN_NO_CONTENT
		);
	});

	it("does not probe the runtime on a cache hit", async () => {
		// The real adapter probes the runtime before it spawns the check.
		mockAdapter.checkForge.mockImplementation(async () => {
			await probeTrustablRuntime();
			return { status: "current", message: "up to date", checkedAt: "now" };
		});
		await checkScannerForgeRun("scanner:abc", "forge:ok");
		await expect(checkScannerForgeRun("scanner:abc", "forge:ok")).resolves.toMatchObject({
			status: "current",
		});
		expect(mockAdapter.checkForge).toHaveBeenCalledTimes(1);
		expect(probeTrustablRuntime).toHaveBeenCalledTimes(1);
	});

	it("still refuses a cached run from another environment", async () => {
		mockAdapter.checkForge.mockResolvedValue({ status: "current", message: "up to date", checkedAt: "now" });
		await checkScannerForgeRun("scanner:abc", "forge:ok");
		(rows.get("scanner:abc") as Row).environment = "staging";
		await expect(checkScannerForgeRun("scanner:abc", "forge:ok")).rejects.toThrow(
			SCANNER_CONNECTOR_NOT_FOUND
		);
	});

	it("refuses a check when the capability flag is absent", async () => {
		mockAdapter.capabilities.mockImplementation(() => ({ install: true, scan: true, listFindings: true }));
		const error = await checkScannerForgeRun("scanner:abc", "forge:ok").catch((err) => err);
		expect(error).toBeInstanceOf(UnsupportedScannerCapabilityError);
		expect(error).toMatchObject({ sourceType: "trustabl", capability: "forge" });
		expect(mockAdapter.checkForge).not.toHaveBeenCalled();
	});
});
