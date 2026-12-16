import { TrustablAdapter } from "@/lib/platform/connectors/scanner/trustabl/adapter";
import {
	__resetScannerProcessRunnerForTests,
	setScannerProcessRunnerForTests,
} from "@/lib/platform/connectors/scanner/process";

jest.mock("@/lib/platform/connectors/scanner/runtime", () => ({
	TRUSTABL_PINNED_VERSION: "v0.1.8",
	probeTrustablRuntime: jest.fn(async () => ({
		installed: true,
		version: "trustabl 0.1.8",
		source: "cache",
		binaryVersion: "v0.1.8",
	})),
	resolveTrustablBinary: jest.fn(async () => ({ bin: "/opt/trustabl", source: "cache" })),
	scannerCliVersionLabel: (runtime: { binaryVersion?: string; version?: string }) =>
		runtime.binaryVersion || runtime.version,
}));

jest.mock("@/lib/platform/connectors/scanner/install", () => ({
	describeTrustablRuntime: jest.fn(async () => ({
		installed: true,
		version: "trustabl 0.1.8",
		source: "cache",
		binaryVersion: "v0.1.8",
		latestVersion: "v0.1.8",
		upgradeAvailable: false,
	})),
	installTrustablCli: jest.fn(async () => ({
		installed: true,
		version: "trustabl 0.1.8",
		source: "cache",
	})),
}));

jest.mock("@/lib/platform/connectors/datasource/http/secret", () => ({
	resolveSourceSecret: jest.fn(async () => ({ raw: "", credentials: {} })),
}));

jest.mock("@/lib/platform/connectors/scanner/trustabl/enrich", () => ({
	runTrustablEnrich: jest.fn(async () => ({ status: "succeeded" })),
}));

import { runTrustablEnrich } from "@/lib/platform/connectors/scanner/trustabl/enrich";
import { describeTrustablRuntime } from "@/lib/platform/connectors/scanner/install";
import { probeTrustablRuntime } from "@/lib/platform/connectors/scanner/runtime";
import { TRUSTABL_ENRICH_PROVIDERS } from "@/lib/platform/connectors/scanner/trustabl/enrich-providers";

function trustablAdapter() {
	return new TrustablAdapter({
		type: "trustabl",
		id: "scanner:1",
		name: "Trustabl",
		settings: { target: "https://github.com/acme/checkout-agent" },
	});
}

describe("Trustabl adapter enrich rules", () => {
	it("offers the Trustabl enrich providers", () => {
		expect(trustablAdapter().enrichProviders()).toBe(TRUSTABL_ENRICH_PROVIDERS);
	});

	it("classifies SECRET- rules as secret findings", () => {
		const adapter = trustablAdapter();
		expect(adapter.isSecretFinding({ ruleId: "SECRET-ENV-001" })).toBe(true);
		expect(adapter.isSecretFinding({ ruleId: "CSDK-101" })).toBe(false);
	});

	it("reports whether the CLI is installed from the runtime probe alone", async () => {
		const adapter = trustablAdapter();
		const healthCheck = jest.spyOn(adapter, "healthCheck");
		(describeTrustablRuntime as jest.Mock).mockClear();
		(probeTrustablRuntime as jest.Mock).mockResolvedValueOnce({ installed: false });
		await expect(adapter.isRuntimeInstalled()).resolves.toBe(false);
		await expect(adapter.isRuntimeInstalled()).resolves.toBe(true);
		expect(healthCheck).not.toHaveBeenCalled();
		expect(describeTrustablRuntime).not.toHaveBeenCalled();
	});
});

describe("Trustabl adapter enrich", () => {
	it("runs the enrich pipeline with the resolved Trustabl binary", async () => {
		const adapter = new TrustablAdapter({
			type: "trustabl",
			id: "scanner:1",
			name: "Trustabl",
			settings: { target: "https://github.com/acme/checkout-agent" },
		});
		const request = { runId: "enrich:1" } as never;
		await expect(adapter.enrich(request)).resolves.toEqual({ status: "succeeded" });
		expect(runTrustablEnrich).toHaveBeenCalledWith(request, { bin: "/opt/trustabl", schema: undefined });
	});
});

describe("Trustabl adapter", () => {
	afterEach(() => {
		__resetScannerProcessRunnerForTests();
	});

	it("scans through the process runner and parses findings", async () => {
		setScannerProcessRunnerForTests({
			run: async ({ argv }) => {
				expect(argv).toEqual([
					"scan",
					"https://github.com/acme/checkout-agent",
					"--format",
					"json",
					"--no-progress",
					"--no-color",
					"--rules-source",
					"production",
				]);
				return {
					exitCode: 1,
					stdout: JSON.stringify({
						scan_id: "abc",
						overall_score: 0.72,
						findings: [
							{ rule_id: "MCP-004", severity: "medium", path: "src/mcp/server.ts", title: "Unsandboxed tool" },
						],
					}),
					stderr: "",
				};
			},
		});
		const adapter = new TrustablAdapter({
			type: "trustabl",
			id: "scanner:1",
			name: "scan",
			environment: "production",
			settings: { target: "https://github.com/acme/checkout-agent", requireSigned: false },
		});
		const job = await adapter.scan();
		expect(job.status).toBe("succeeded");
		expect(job.exitCode).toBe(1);
		expect(job.findings?.[0].ruleId).toBe("MCP-004");
		expect(job.report?.scanId).toBe("abc");
		expect(job.report?.overallScore).toBe(0.72);
		expect(job.params?.rulesSource).toBe("production");
		expect(job.params?.requireSigned).toBe(false);
		expect(job.cliVersion).toBe("v0.1.8");
	});

	it("lets per-run flags override connector defaults", async () => {
		setScannerProcessRunnerForTests({
			run: async ({ argv }) => {
				expect(argv).toEqual([
					"scan",
					"https://github.com/acme/checkout-agent",
					"--format",
					"json",
					"--no-progress",
					"--no-color",
					"--detectors",
					"mcp",
					"--strict",
					"--secret-scan",
					"--vuln-scan",
					"--license-scan",
					"--rules-repo",
					"https://github.com/acme/rules",
					"--rules-ref",
					"v1",
					"--rules-source",
					"staging",
					"--require-signed",
					"--no-rules-update",
					"--verbose",
				]);
				return { exitCode: 0, stdout: "{}", stderr: "" };
			},
		});
		const adapter = new TrustablAdapter({
			type: "trustabl",
			id: "scanner:1",
			name: "scan",
			environment: "production",
			settings: {
				target: "https://github.com/acme/checkout-agent",
				ref: "main",
				detectors: "claude_sdk",
				strict: false,
				requireSigned: false,
			},
		});
		const job = await adapter.scan({
			ref: "develop",
			detectors: "mcp",
			strict: true,
			secretScan: true,
			vulnScan: true,
			licenseScan: true,
			requireSigned: true,
			rulesRepo: "https://github.com/acme/rules",
			rulesRef: "v1",
			rulesSource: "staging",
			noRulesUpdate: true,
			verbose: true,
		});
		expect(job.status).toBe("succeeded");
		expect(job.ref).toBe("develop");
		expect(job.params?.detectors).toBe("mcp");
	});

	it("treats exit code 2 as a scanner failure", async () => {
		setScannerProcessRunnerForTests({
			run: async () => ({
				exitCode: 2,
				stdout: "",
				stderr: "no usable rules",
			}),
		});
		const adapter = new TrustablAdapter({
			type: "trustabl",
			id: "scanner:1",
			name: "scan",
			settings: { target: "https://github.com/acme/checkout-agent" },
		});
		const job = await adapter.scan();
		expect(job.status).toBe("failed");
		expect(job.error).toMatch(/no usable rules/);
	});
});
