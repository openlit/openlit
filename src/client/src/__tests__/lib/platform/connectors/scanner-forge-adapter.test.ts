import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TrustablAdapter, trustablAdapterFactory } from "@/lib/platform/connectors/scanner/trustabl/adapter";
import {
	__resetScannerProcessRunnerForTests,
	setScannerProcessRunnerForTests,
	type ScannerProcessRunInput,
} from "@/lib/platform/connectors/scanner/process";
import { probeTrustablRuntime } from "@/lib/platform/connectors/scanner/runtime";
import { FALLBACK_FORGE_POLICIES } from "@/lib/platform/connectors/scanner/trustabl/forge-policies";
import type { ScannerForgeAdapterInput, ScannerJob } from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_FORGE_EMPTY_OUTPUT,
	SCANNER_FORGE_OUTPUT_TOO_LARGE,
	SCANNER_FORGE_POLICY_UNKNOWN,
	SCANNER_FORGE_UNSUPPORTED,
	SCANNER_FORGE_RUNTIME_NOT_INSTALLED,
} from "@/constants/messages/en";

const SKILL = readFileSync(join(__dirname, "../../../../../e2e/fixtures/cli/forge-skill.md"), "utf8");
const POLICIES = ["claude_sdk", "mcp", "claude_skill"];

jest.mock("@/lib/platform/connectors/scanner/runtime", () => ({
	TRUSTABL_PINNED_VERSION: "v0.1.8",
	probeTrustablRuntime: jest.fn(),
	resolveTrustablBinary: jest.fn(async () => ({ bin: "/opt/trustabl", source: "cache" })),
	scannerCliVersionLabel: (runtime: { binaryVersion?: string; version?: string }) =>
		runtime.binaryVersion || runtime.version,
}));

jest.mock("@/lib/platform/connectors/scanner/install", () => ({
	describeTrustablRuntime: jest.fn(),
	installTrustablCli: jest.fn(),
}));

jest.mock("@/lib/platform/connectors/datasource/http/secret", () => ({
	resolveSourceSecret: jest.fn(async () => ({ raw: "", credentials: { githubToken: "ghp_secret" } })),
}));

const installedRuntime = {
	installed: true,
	version: "trustabl 0.1.8",
	source: "cache",
	binaryVersion: "v0.1.8",
	forge: {
		version: "v0.1.8",
		policies: POLICIES,
		flags: [{ flag: "rules-ref", key: "rulesRef", kind: "string", group: "rules", help: "" }],
	},
};

function adapter() {
	return new TrustablAdapter({
		type: "trustabl",
		id: "scanner:1",
		name: "scan",
		environment: "production",
		settings: { target: "https://github.com/acme/agent" },
	});
}

function forgeInput(over: Partial<ScannerForgeAdapterInput> = {}): ScannerForgeAdapterInput {
	return {
		target: "https://github.com/acme/agent",
		policies: ["claude_sdk", "mcp"],
		fileName: "SKILL.md",
		policySource: { kind: "scan", jobId: "job:1", scannedAt: "2026-11-09T10:45:45.000Z" },
		...over,
	};
}

describe("Trustabl adapter forge", () => {
	beforeEach(() => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue(installedRuntime);
	});

	afterEach(() => {
		__resetScannerProcessRunnerForTests();
	});

	it("advertises the forge capability", () => {
		expect(trustablAdapterFactory.describe().capabilities.forge).toBe(true);
	});

	it("runs forge in an empty temp directory and reads SKILL.md from stdout", async () => {
		let seen: ScannerProcessRunInput | undefined;
		let cwdWasEmpty = false;
		setScannerProcessRunnerForTests({
			run: async (input) => {
				seen = input;
				cwdWasEmpty = readdirSync(String(input.cwd)).length === 0;
				return { exitCode: 0, stdout: SKILL, stderr: "" };
			},
		});
		const run = await adapter().forge(forgeInput());
		expect(seen?.argv).toEqual(["forge", "--policy", "claude_sdk,mcp"]);
		expect(seen?.cwd?.startsWith(tmpdir())).toBe(true);
		expect(cwdWasEmpty).toBe(true);
		expect(existsSync(String(seen?.cwd))).toBe(false);
		expect(seen?.env.GITHUB_TOKEN).toBeUndefined();
		expect(seen?.env.GH_TOKEN).toBeUndefined();
		expect(run).toMatchObject({
			status: "succeeded",
			target: "https://github.com/acme/agent",
			policies: ["claude_sdk", "mcp"],
			fileName: "SKILL.md",
			exitCode: 0,
			cliVersion: "v0.1.8",
			command: "trustabl forge --policy claude_sdk,mcp",
			policySource: { kind: "scan", jobId: "job:1" },
		});
		expect(run.id).toMatch(/^forge:[A-Za-z0-9_-]+$/);
		expect(run.content).toBe(SKILL);
		expect(run.summary?.ruleCount).toBe(75);
	});

	it("forge commands get the allowlisted env", async () => {
		const saved = { ...process.env };
		process.env.NEXTAUTH_SECRET = "nextauth-secret-value";
		process.env.DATABASE_URL = "postgres://user:pass@db/openlit";
		const envs: NodeJS.ProcessEnv[] = [];
		setScannerProcessRunnerForTests({
			run: async (input) => {
				envs.push(input.env);
				return { exitCode: 0, stdout: SKILL, stderr: "" };
			},
		});
		try {
			await adapter().forge(forgeInput());
			await adapter().checkForge(SKILL);
		} finally {
			process.env = saved;
		}
		expect(envs).toHaveLength(2);
		for (const env of envs) {
			expect(env.NEXTAUTH_SECRET).toBeUndefined();
			expect(env.DATABASE_URL).toBeUndefined();
			expect(env.TRUSTABL_TELEMETRY).toBe("disabled");
		}
	});

	it("passes XDG_CACHE_HOME to forge commands when set", async () => {
		const saved = { ...process.env };
		process.env.XDG_CACHE_HOME = "/var/cache/openlit";
		const envs: NodeJS.ProcessEnv[] = [];
		setScannerProcessRunnerForTests({
			run: async (input) => {
				envs.push(input.env);
				return { exitCode: 0, stdout: SKILL, stderr: "" };
			},
		});
		try {
			await adapter().forge(forgeInput());
			await adapter().checkForge(SKILL);
		} finally {
			process.env = saved;
		}
		expect(envs).toHaveLength(2);
		for (const env of envs) expect(env.XDG_CACHE_HOME).toBe("/var/cache/openlit");
	});

	it("omits XDG_CACHE_HOME when unset", async () => {
		const saved = { ...process.env };
		delete process.env.XDG_CACHE_HOME;
		const envs: NodeJS.ProcessEnv[] = [];
		setScannerProcessRunnerForTests({
			run: async (input) => {
				envs.push(input.env);
				return { exitCode: 0, stdout: SKILL, stderr: "" };
			},
		});
		try {
			await adapter().forge(forgeInput());
			await adapter().checkForge(SKILL);
		} finally {
			process.env = saved;
		}
		expect(envs).toHaveLength(2);
		for (const env of envs) expect("XDG_CACHE_HOME" in env).toBe(false);
	});

	it("passes the rules ref when the CLI supports it", async () => {
		let argv: string[] = [];
		setScannerProcessRunnerForTests({
			run: async (input) => {
				argv = input.argv;
				return { exitCode: 0, stdout: SKILL, stderr: "" };
			},
		});
		await adapter().forge(forgeInput({ rulesRef: "v1" }));
		expect(argv).toEqual(["forge", "--policy", "claude_sdk,mcp", "--rules-ref", "v1"]);
	});

	it("rejects policies the installed CLI does not accept before running", async () => {
		const run = jest.fn();
		setScannerProcessRunnerForTests({ run });
		await expect(adapter().forge(forgeInput({ policies: ["nope"] }))).rejects.toThrow(
			SCANNER_FORGE_POLICY_UNKNOWN("nope")
		);
		expect(run).not.toHaveBeenCalled();
	});

	it("marks the run failed with the CLI error line", async () => {
		setScannerProcessRunnerForTests({
			run: async () => ({
				exitCode: 1,
				stdout: "",
				stderr: 'trustabl forge: unknown policy category "x"\nmore detail',
			}),
		});
		const run = await adapter().forge(forgeInput());
		expect(run.status).toBe("failed");
		expect(run.error).toBe('trustabl forge: unknown policy category "x"');
		expect(run.content).toBeUndefined();
	});

	it("fails on empty output", async () => {
		setScannerProcessRunnerForTests({ run: async () => ({ exitCode: 0, stdout: "  ", stderr: "" }) });
		const run = await adapter().forge(forgeInput());
		expect(run.status).toBe("failed");
		expect(run.error).toBe(SCANNER_FORGE_EMPTY_OUTPUT);
	});

	it("fails on output larger than 512 KB", async () => {
		setScannerProcessRunnerForTests({
			run: async () => ({ exitCode: 0, stdout: "x".repeat(512 * 1024 + 1), stderr: "" }),
		});
		const run = await adapter().forge(forgeInput());
		expect(run.status).toBe("failed");
		expect(run.error).toBe(SCANNER_FORGE_OUTPUT_TOO_LARGE);
	});

	it("records a Forge-specific message when the CLI is missing", async () => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue({ installed: false });
		const run = await adapter().forge(forgeInput());
		expect(run.status).toBe("runtime-missing");
		expect(run.error).toBe(SCANNER_FORGE_RUNTIME_NOT_INSTALLED);
	});

	it("fails when the installed CLI has no forge command", async () => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue({ ...installedRuntime, forge: undefined });
		const run = await adapter().forge(forgeInput());
		expect(run.status).toBe("failed");
		expect(run.error).toBe(SCANNER_FORGE_UNSUPPORTED);
	});
});

describe("Trustabl adapter forge check", () => {
	beforeEach(() => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue(installedRuntime);
	});

	afterEach(() => {
		__resetScannerProcessRunnerForTests();
	});

	it("writes SKILL.md to a temp directory and runs forge check on it", async () => {
		let seen: ScannerProcessRunInput | undefined;
		let written = "";
		setScannerProcessRunnerForTests({
			run: async (input) => {
				seen = input;
				written = readFileSync(join(String(input.cwd), "SKILL.md"), "utf8");
				return {
					exitCode: 1,
					stdout: "outdated: generated from 0000000, current rules are 9eca09d\n",
					stderr: "",
				};
			},
		});
		const check = await adapter().checkForge(SKILL, "v1");
		expect(seen?.argv).toEqual(["forge", "check", "SKILL.md", "--rules-ref", "v1"]);
		expect(written).toBe(SKILL);
		expect(existsSync(String(seen?.cwd))).toBe(false);
		expect(check).toMatchObject({
			status: "stale",
			message: "outdated: generated from 0000000, current rules are 9eca09d",
		});
	});

	it("reports an error when the CLI is missing", async () => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue({ installed: false });
		const check = await adapter().checkForge(SKILL);
		expect(check).toMatchObject({ status: "error", message: SCANNER_FORGE_RUNTIME_NOT_INSTALLED });
	});
});

describe("Trustabl adapter forge policies", () => {
	const TARGET = "https://github.com/acme/agent";
	const SCAN: ScannerJob = {
		id: "job:scan1",
		status: "succeeded",
		target: TARGET,
		startedAt: "2026-11-09T10:45:45.000Z",
		report: { sdks: ["claude_agent_sdk"], mcpCount: 1 },
		findings: [],
	};
	const SCAN_SOURCE = { kind: "scan", jobId: SCAN.id, scannedAt: SCAN.startedAt };

	beforeEach(() => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue(installedRuntime);
	});

	it("reads the forge schema from the installed CLI", async () => {
		await expect(adapter().forgeSchema()).resolves.toEqual(installedRuntime.forge);
	});

	it("has no forge schema when the runtime probe fails", async () => {
		(probeTrustablRuntime as jest.Mock).mockRejectedValue(new Error("probe failed"));
		await expect(adapter().forgeSchema()).resolves.toBeUndefined();
	});

	it("prefills policies from the latest scan of the repository", async () => {
		await expect(
			adapter().resolveForgePolicies({ jobs: [SCAN], target: TARGET, policies: [] })
		).resolves.toEqual({ policies: ["claude_sdk", "mcp"], source: SCAN_SOURCE });
	});

	it("uses the fallback policy list when the CLI reports none", async () => {
		(probeTrustablRuntime as jest.Mock).mockResolvedValue({ ...installedRuntime, forge: undefined });
		const job = { ...SCAN, report: { sdks: ["openshell"] } };
		expect(FALLBACK_FORGE_POLICIES).toContain("openshell");
		await expect(
			adapter().resolveForgePolicies({ jobs: [job], target: TARGET, policies: [] })
		).resolves.toEqual({ policies: ["openshell"], source: SCAN_SOURCE });
	});

	it("resolves no policies when the repository has no scan", async () => {
		await expect(
			adapter().resolveForgePolicies({ jobs: [], target: TARGET, policies: [] })
		).resolves.toEqual({ policies: [], source: { kind: "manual" } });
	});

	it("keeps explicit policies and records the scan they came from", async () => {
		await expect(
			adapter().resolveForgePolicies({
				jobs: [SCAN],
				target: TARGET,
				policies: ["openai_sdk"],
				sourceJobId: SCAN.id,
			})
		).resolves.toEqual({ policies: ["openai_sdk"], source: SCAN_SOURCE });
	});

	it("marks explicit policies without a known scan as manual", async () => {
		await expect(
			adapter().resolveForgePolicies({ jobs: [], target: TARGET, policies: ["mcp"], sourceJobId: "job:missing" })
		).resolves.toEqual({ policies: ["mcp"], source: { kind: "manual" } });
	});

	it("does not credit a failed scan with explicit policies", async () => {
		const failed = { ...SCAN, status: "failed" as const };
		await expect(
			adapter().resolveForgePolicies({ jobs: [failed], target: TARGET, policies: ["mcp"], sourceJobId: SCAN.id })
		).resolves.toEqual({ policies: ["mcp"], source: { kind: "manual" } });
	});

	it("does not credit a scan of another repository with explicit policies", async () => {
		await expect(
			adapter().resolveForgePolicies({
				jobs: [SCAN],
				target: "https://github.com/acme/other",
				policies: ["mcp"],
				sourceJobId: SCAN.id,
			})
		).resolves.toEqual({ policies: ["mcp"], source: { kind: "manual" } });
	});
});
