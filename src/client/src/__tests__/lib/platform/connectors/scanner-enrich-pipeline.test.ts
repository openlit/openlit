/**
 * @jest-environment node
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

jest.mock("@/lib/platform/connectors/scanner/enrich-workspace", () => ({
	...jest.requireActual("@/lib/platform/connectors/scanner/enrich-workspace"),
	createEnrichWorkspace: jest.fn(),
}));

import { createEnrichWorkspace, ScannerWorkspaceError } from "@/lib/platform/connectors/scanner/enrich-workspace";
import {
	buildTrustablEnrichEnv,
	runTrustablEnrich,
} from "@/lib/platform/connectors/scanner/trustabl/enrich";
import {
	__resetScannerProcessRunnerForTests,
	setScannerProcessRunnerForTests,
	type ScannerProcessRunInput,
} from "@/lib/platform/connectors/scanner/process";
import type {
	ScannerEnrichRequest,
	ScannerEnrichRun,
	ScannerFinding,
} from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_ENRICH_APPLIED_BY_OPENLIT,
	SCANNER_ENRICH_CANCELLED,
	SCANNER_ENRICH_CLONE_UNAVAILABLE,
	SCANNER_ENRICH_FAILED,
	SCANNER_ENRICH_NOT_DETECTED,
	SCANNER_ENRICH_PATH_OUTSIDE,
	SCANNER_ENRICH_STILL_DETECTED,
	SCANNER_REPO_NOT_FOUND,
	SCANNER_ENRICH_TIMED_OUT,
} from "@/constants/messages/en";

const FIXTURES = join(__dirname, "../../../fixtures/trustabl-enrich");
const SCAN = JSON.parse(readFileSync(join(FIXTURES, "scan.json"), "utf8"));
const APPLIED = JSON.parse(readFileSync(join(FIXTURES, "enrich-applied.json"), "utf8"));
const ORIGINAL = readFileSync(join(FIXTURES, "agent.py"), "utf8");
const SHA = "826b268f0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f";

const finding: ScannerFinding = {
	id: "finding-2",
	ruleId: "CSDK-101",
	severity: "high",
	category: "claude_sdk",
	scope: "agent",
	toolName: "data-analyst",
	path: "agent/agent.py",
	line: 4,
	endLine: 9,
	title: "Claude subagent is granted the Bash tool",
};

type EnrichMode =
	| "fix"
	| "noop"
	| "provider-error"
	| "echo-key"
	| "not-applied"
	| "hang"
	| "hang-error"
	| "stream-abort"
	| "secrets"
	| "secrets-unresolved"
	| "declined"
	| "declined-elsewhere"
	| "declined-false-positive"
	| "declined-noop"
	| "declined-overreach"
	| "exit-error";

const SECRET_KEY = "proxy-key-0123456789abcdef";
const SECRET_GITHUB_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const FIXED_TOOLS = '        tools=["Glob", "Read", "Write"],';

/** What the CLI returns when its content anchor check skips --apply. */
function declined(row: Record<string, unknown>, fields: Record<string, unknown>) {
	const line = Number(fields.line_start);
	return Promise.resolve({
		exitCode: 0,
		stdout: JSON.stringify({ findings: [{ ...row, enriched: true, ...fields }] }),
		stderr: `enriching 1/1 findings (grouped by file)\nwarn: skipping --apply fix for agent/agent.py lines ${line}-${line} (CSDK-101): the file no longer matches what the model reviewed (changed since the scan?); left unchanged\n`,
	});
}

let root: string;
let calls: ScannerProcessRunInput[];
let modes: EnrichMode[];

/** Stand-in for the Trustabl CLI: scans by file content, enriches per mode. */
function fakeTrustabl(input: ScannerProcessRunInput) {
	calls.push(input);
	const repo = join(input.cwd || "", "repo");
	const file = join(repo, "agent", "agent.py");
	if (input.argv[0] === "scan") {
		const flagged = readFileSync(file, "utf8").includes('"Bash"');
		const findings = SCAN.findings.filter((row: { rule_id: string }) => flagged || row.rule_id !== "CSDK-101");
		return Promise.resolve({ exitCode: 1, stdout: JSON.stringify({ ...SCAN, findings }), stderr: "skipped rule: X\n" });
	}
	const mode = modes.shift() || "fix";
	if (mode === "hang") {
		// Like execFile: an already-aborted signal rejects at once.
		return new Promise<never>((_resolve, reject) => {
			const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
			if (input.signal?.aborted) abort();
			input.signal?.addEventListener("abort", abort);
		});
	}
	if (mode === "hang-error") {
		// The stream fails with a plain error once the user cancels.
		return new Promise<never>((_resolve, reject) => {
			const fail = () => reject(new Error("socket hang up"));
			if (input.signal?.aborted) fail();
			input.signal?.addEventListener("abort", fail);
		});
	}
	if (mode === "stream-abort") {
		// An internal abort: the run's own cancel signal is untouched.
		return Promise.reject(Object.assign(new Error("stream aborted"), { name: "AbortError" }));
	}
	const row = { ...SCAN.findings.find((item: { rule_id: string }) => item.rule_id === "CSDK-101") };
	if (mode === "provider-error") {
		return Promise.resolve({
			exitCode: 0,
			stdout: JSON.stringify({ findings: [{ ...row, enriched: false }] }),
			stderr: 'enriching 1/1 findings (grouped by file)\nwarn: llm enrich agent/agent.py: claude api: 401 Unauthorized key sk-ant-api03-secretsecret\n',
		});
	}
	if (mode === "echo-key") {
		const key = input.env.ANTHROPIC_API_KEY;
		return Promise.resolve({
			exitCode: 0,
			stdout: JSON.stringify({ findings: [{ ...row, enriched: false }] }),
			stderr: `debug: using key ${key}\nwarn: llm enrich agent/agent.py: rejected key ${key}\n`,
		});
	}
	if (mode === "not-applied") {
		return Promise.resolve({
			exitCode: 0,
			stdout: JSON.stringify({ findings: [{ ...row, enriched: true, applied: false }] }),
			stderr: "enriching 1/1 findings (grouped by file)\n",
		});
	}
	if (mode === "declined") return declined(row, { line_start: 6, line_end: 6, replacement: FIXED_TOOLS });
	if (mode === "declined-elsewhere") return declined(row, { line_start: 1, line_end: 1, replacement: "import os" });
	if (mode === "declined-false-positive") {
		return declined(row, { line_start: 6, line_end: 6, replacement: FIXED_TOOLS, false_positive: true });
	}
	if (mode === "declined-overreach") {
		// Overlaps the finding (lines 4-9) but reaches past it to the end of the file.
		return declined(row, { line_start: 6, line_end: 12, replacement: FIXED_TOOLS });
	}
	if (mode === "declined-noop") {
		return declined(row, {
			line_start: 5,
			line_end: 5,
			replacement: '        description="Analyses data and summarises it.",',
		});
	}
	writeFileSync(`${file}.trustabl.bak`, readFileSync(file));
	if (mode === "secrets" || mode === "secrets-unresolved") {
		if (mode === "secrets") writeFileSync(file, readFileSync(file, "utf8").replace('"Bash", ', ""));
		const leak = `${SECRET_KEY} ${SECRET_GITHUB_TOKEN}`;
		const diff = `--- a/agent/agent.py\n+++ b/agent/agent.py\n@@ -4,5 +4,5 @@\n     api_key="${SECRET_KEY}",\n-        tools=["Glob", "Read", "Bash", "Write"],\n+        tools=["Glob", "Read", "Write"],\n     token="${SECRET_GITHUB_TOKEN}",\n`;
		return Promise.resolve({
			exitCode: 0,
			stdout: JSON.stringify({
				findings: [{ ...row, enriched: true, applied: true, diff, ai_explanation: `Found ${leak}`, ai_fix: `Removed Bash, kept ${leak}` }],
			}),
			stderr: "enriching 1/1 findings (grouped by file)\n",
		});
	}
	if (mode === "fix" || mode === "exit-error") {
		writeFileSync(file, readFileSync(file, "utf8").replace('"Bash", ', ""));
	}
	if (mode === "exit-error") {
		// Usable output, but the command still reports an error.
		return Promise.resolve({
			exitCode: 1,
			stdout: JSON.stringify(APPLIED),
			stderr: "Error: write enriched output: disk quota exceeded\n",
		});
	}
	return Promise.resolve({
		exitCode: 0,
		stdout: JSON.stringify(APPLIED),
		stderr: "enriching 1/1 findings (grouped by file)\napplied 1 fix(es) to agent/agent.py\n",
	});
}

function request(overrides: Partial<ScannerEnrichRequest> = {}): ScannerEnrichRequest & { progress: Partial<ScannerEnrichRun>[] } {
	const progress: Partial<ScannerEnrichRun>[] = [];
	return {
		runId: "enrich:test",
		finding,
		alertNumber: 2,
		target: "https://github.com/acme/agents",
		params: { provider: "anthropic", attempts: 1, recheck: true, baseRef: "main" },
		providerKey: "sk-ant-test-key",
		signal: new AbortController().signal,
		onProgress: async (run) => {
			progress.push(JSON.parse(JSON.stringify(run)));
		},
		progress,
		...overrides,
	};
}

beforeEach(() => {
	calls = [];
	modes = [];
	root = mkdtempSync(join(tmpdir(), "openlit-enrich-test-"));
	mkdirSync(join(root, "repo", "agent"), { recursive: true });
	writeFileSync(join(root, "repo", "agent", "agent.py"), ORIGINAL);
	(createEnrichWorkspace as jest.Mock).mockResolvedValue({
		root,
		repoDir: join(root, "repo"),
		commitSha: SHA,
		ref: "main",
		durationMs: 2100,
	});
	setScannerProcessRunnerForTests({ run: fakeTrustabl });
});

afterEach(() => {
	__resetScannerProcessRunnerForTests();
	rmSync(root, { recursive: true, force: true });
	delete process.env.OPENAI_API_KEY;
});

const run = (req: ScannerEnrichRequest) => runTrustablEnrich(req, { bin: "/opt/trustabl" });

describe("runTrustablEnrich", () => {
	it("enriches, re-checks and returns the diff", async () => {
		const req = request();
		const result = await run(req);
		expect(result).toMatchObject({
			status: "succeeded",
			commitSha: SHA,
			attempt: 1,
			resolved: true,
			newFindings: 0,
			additions: 1,
			deletions: 1,
			explanation: "The data-analyst subagent lists Bash, so any delegated task can run shell commands.",
		});
		expect(result.diff).toContain('+        tools=["Glob", "Read", "Write"],');
		expect(result.steps?.map((step) => [step.key, step.status])).toEqual([
			["clone", "done"],
			["enrich", "done"],
			["recheck", "done"],
			["diff", "done"],
		]);
		expect(result.steps?.[0].detail).toBe("main @ 826b268");
		expect(result.log).toContain("$ trustabl enrich --input finding-2.json --repo repo --apply --diff");
		expect(result.log).toContain("enriching 1/1 findings (grouped by file)");
		expect(existsSync(root)).toBe(false);
	});

	it("logs a singular count for one finding", async () => {
		setScannerProcessRunnerForTests({
			run: (input) =>
				input.argv[0] === "scan"
					? Promise.resolve({
							exitCode: 1,
							stdout: JSON.stringify({ ...SCAN, findings: [SCAN.findings[1]] }),
							stderr: "",
						})
					: fakeTrustabl(input),
		});
		const result = await run(request());
		expect(result.log).toContain("1 finding");
		expect(result.log).not.toContain("1 findings");
	});

	it("runs scan and enrich in the working copy with relative paths", async () => {
		await run(request());
		expect(calls.map((call) => call.argv.slice(0, 2))).toEqual([
			["scan", "repo"],
			["enrich", "--input"],
			["scan", "repo"],
		]);
		expect(calls[0].argv).toEqual(expect.arrayContaining(["--format", "json", "--detectors", "claude_sdk"]));
		expect(calls.every((call) => call.cwd === root && call.bin === "/opt/trustabl")).toBe(true);
	});

	it("re-checks with the scan's own options", async () => {
		const flag = (name: string) => ({ flag: name, key: name, kind: "string" as const, group: "scan" as const, help: "" });
		const schema = { flags: ["detectors", "vuln-scan", "license-scan", "max-files", "rules-ref"].map(flag) };
		await runTrustablEnrich(
			request({
				scanParams: { vulnScan: true, licenseScan: true, extras: { maxFiles: "50" }, rulesRef: "v1" },
			}),
			{ bin: "/opt/trustabl", schema }
		);
		const scan = calls.find((call) => call.argv[0] === "scan")!.argv;
		expect(scan).toEqual(
			expect.arrayContaining(["--vuln-scan", "--license-scan", "--max-files", "50", "--rules-ref", "v1", "--detectors", "claude_sdk"])
		);
		expect(scan.indexOf("50")).toBe(scan.indexOf("--max-files") + 1);
		expect(scan.indexOf("v1")).toBe(scan.indexOf("--rules-ref") + 1);
	});

	it("never passes --no-rules-update to the re-check, which runs with an empty HOME", async () => {
		const flag = (name: string) => ({ flag: name, key: name, kind: "string" as const, group: "scan" as const, help: "" });
		const schema = { flags: ["detectors", "no-rules-update", "vuln-scan"].map(flag) };
		await runTrustablEnrich(
			request({ scanParams: { vulnScan: true, noRulesUpdate: true } as ScannerEnrichRequest["scanParams"] }),
			{ bin: "/opt/trustabl", schema }
		);
		const scan = calls.find((call) => call.argv[0] === "scan")!.argv;
		expect(scan).toContain("--vuln-scan");
		expect(scan).not.toContain("--no-rules-update");
	});

	it("passes exactly one provider key and an isolated HOME", async () => {
		process.env.OPENAI_API_KEY = "sk-host-key-should-not-leak";
		await run(request({ params: { provider: "anthropic", model: "claude-sonnet-4-5", attempts: 1, recheck: true } }));
		const enrichCall = calls.find((call) => call.argv[0] === "enrich")!;
		expect(enrichCall.env.ANTHROPIC_API_KEY).toBe("sk-ant-test-key");
		expect(enrichCall.env.TRUSTABL_LLM_MODEL).toBe("claude-sonnet-4-5");
		expect(enrichCall.env.OPENAI_API_KEY).toBeUndefined();
		expect(enrichCall.env.GOOGLE_API_KEY).toBeUndefined();
		expect(enrichCall.env.HOME).toBe(join(root, "home"));
		const scanCall = calls.find((call) => call.argv[0] === "scan")!;
		expect(scanCall.env.ANTHROPIC_API_KEY).toBeUndefined();
	});

	it("skips the re-check when disabled", async () => {
		const result = await run(request({ params: { provider: "anthropic", attempts: 1, recheck: false } }));
		expect(result.status).toBe("succeeded");
		expect(result.resolved).toBeUndefined();
		expect(result.steps?.[2]).toMatchObject({ key: "recheck", status: "skipped" });
		expect(calls.filter((call) => call.argv[0] === "scan")).toHaveLength(1);
	});

	it("retries from the original file when the re-check still detects the finding", async () => {
		modes = ["noop", "fix"];
		const result = await run(request({ params: { provider: "anthropic", attempts: 2, recheck: true } }));
		expect(result).toMatchObject({ status: "succeeded", attempt: 2, resolved: true });
		expect(calls.filter((call) => call.argv[0] === "enrich")).toHaveLength(2);
	});

	it("fails with a partial diff when every attempt is still detected", async () => {
		modes = ["noop", "noop"];
		const result = await run(request({ params: { provider: "anthropic", attempts: 2, recheck: true } }));
		expect(result).toMatchObject({
			status: "failed",
			failure: "still-detected",
			attempt: 2,
			error: SCANNER_ENRICH_STILL_DETECTED("CSDK-101", 2),
		});
		expect(result.partialDiff).toContain("tools=");
		expect(result.explanation).toBe(APPLIED.findings[0].ai_explanation);
		expect(result.diff).toBeUndefined();
		expect(result.steps?.map((step) => step.status)).toEqual(["done", "done", "failed", "skipped"]);
		expect(result.steps?.[2].detail).toBe("still detected at agent/agent.py:4-9");
	});

	it("stops on a provider error without retrying", async () => {
		modes = ["provider-error"];
		const result = await run(request({ params: { provider: "anthropic", attempts: 2, recheck: true } }));
		expect(result).toMatchObject({ status: "failed", failure: "provider" });
		expect(result.error).toContain("401 Unauthorized");
		expect(JSON.stringify(result)).not.toContain("sk-ant-api03-secretsecret");
		expect(calls.filter((call) => call.argv[0] === "enrich")).toHaveLength(1);
	});

	it("redacts the provider key value from the log and error whatever its format", async () => {
		modes = ["echo-key"];
		const key = "proxy-key-0123456789abcdef";
		const req = request({ providerKey: key });
		const result = await run(req);
		expect(result).toMatchObject({ status: "failed", failure: "provider" });
		expect(result.error).toContain("rejected key");
		expect(JSON.stringify(result)).not.toContain(key);
		expect(JSON.stringify(req.progress)).not.toContain(key);
	});

	it("fails when no change could be applied", async () => {
		modes = ["not-applied"];
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "not-applied" });
	});

	it("applies a declined fix itself and re-checks it", async () => {
		modes = ["declined"];
		const result = await run(request());
		expect(result).toMatchObject({ status: "succeeded", resolved: true, newFindings: 0 });
		expect(result.diff).toContain('-        tools=["Glob", "Read", "Bash", "Write"],');
		expect(result.diff).toContain(`+${FIXED_TOOLS}`);
		expect(result.log).toContain(SCANNER_ENRICH_APPLIED_BY_OPENLIT("agent/agent.py:6"));
		expect(calls.filter((call) => call.argv[0] === "scan")).toHaveLength(2);
	});

	it("does not apply a declined fix outside the finding", async () => {
		modes = ["declined-elsewhere"];
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "not-applied" });
		// No change was written, so there was nothing to re-check.
		expect(calls.filter((call) => call.argv[0] === "scan")).toHaveLength(1);
	});

	it("does not apply a declined fix that reaches past the finding", async () => {
		modes = ["declined-overreach"];
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "not-applied" });
		expect(calls.filter((call) => call.argv[0] === "scan")).toHaveLength(1);
	});

	it("fails when the enrich command exits with an error", async () => {
		modes = ["exit-error"];
		const result = await run(request({ params: { provider: "anthropic", attempts: 2, recheck: true } }));
		expect(result).toMatchObject({ status: "failed", failure: "error" });
		expect(result.error).toContain("disk quota exceeded");
		expect(result.diff).toBeUndefined();
		expect(calls.filter((call) => call.argv[0] === "enrich")).toHaveLength(1);
	});

	it("does not apply a declined fix the model marks a false positive", async () => {
		modes = ["declined-false-positive"];
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "not-applied" });
		expect(calls.filter((call) => call.argv[0] === "scan")).toHaveLength(1);
	});

	it("retries a fallback fix from the original file", async () => {
		modes = ["declined-noop", "declined"];
		const result = await run(request({ params: { provider: "anthropic", attempts: 2, recheck: true, baseRef: "main" } }));
		expect(result).toMatchObject({ status: "succeeded", attempt: 2, resolved: true });
		expect(calls.filter((call) => call.argv[0] === "enrich")).toHaveLength(2);
		// Attempt 2's change is diffed against the original, not attempt 1's edit.
		expect(result.diff).not.toContain("summarises");
	});

	it("fails when the finding is no longer detected", async () => {
		writeFileSync(join(root, "repo", "agent", "agent.py"), ORIGINAL.replace('"Bash", ', ""));
		const result = await run(request());
		expect(result).toMatchObject({
			status: "failed",
			failure: "not-found",
			error: SCANNER_ENRICH_NOT_DETECTED("main"),
		});
		expect(calls.some((call) => call.argv[0] === "enrich")).toBe(false);
	});

	it("refuses a finding whose file resolves outside the working copy", async () => {
		const outside = join(tmpdir(), `enrich-outside-${Date.now()}.py`);
		writeFileSync(outside, ORIGINAL);
		rmSync(join(root, "repo", "agent", "agent.py"));
		symlinkSync(outside, join(root, "repo", "agent", "agent.py"));
		try {
			const result = await run(request());
			expect(result).toMatchObject({ status: "failed", failure: "error", error: SCANNER_ENRICH_PATH_OUTSIDE });
			expect(calls.some((call) => call.argv[0] === "enrich")).toBe(false);
			expect(readFileSync(outside, "utf8")).toBe(ORIGINAL);
		} finally {
			rmSync(outside, { force: true });
		}
	});

	it("reports a cancelled run and removes the working copy", async () => {
		modes = ["hang"];
		const controller = new AbortController();
		const req = request({ signal: controller.signal });
		const pending = run(req);
		while (!calls.some((call) => call.argv[0] === "enrich")) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		controller.abort();
		const result = await pending;
		expect(result.status).toBe("cancelled");
		expect(existsSync(root)).toBe(false);
	});

	it("ends as cancelled when the user cancels while the stream errors", async () => {
		modes = ["hang-error"];
		const controller = new AbortController();
		const pending = run(request({ signal: controller.signal }));
		while (!calls.some((call) => call.argv[0] === "enrich")) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		controller.abort();
		await expect(pending).resolves.toMatchObject({ status: "cancelled", error: SCANNER_ENRICH_CANCELLED });
	});

	it("ends as failed when an internal stream aborts without a user cancel", async () => {
		modes = ["stream-abort"];
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "error", error: SCANNER_ENRICH_FAILED });
		expect(result.error).not.toBe(SCANNER_ENRICH_CANCELLED);
		expect(existsSync(root)).toBe(false);
	});

	it("stores diff, explanation and fixSummary redacted", async () => {
		modes = ["secrets"];
		const result = await run(request({ providerKey: SECRET_KEY, githubToken: SECRET_GITHUB_TOKEN }));
		expect(result.status).toBe("succeeded");
		expect(result.diff).toContain('+        tools=["Glob", "Read", "Write"],');
		expect(result.diff).toContain("[redacted]");
		expect(result.explanation).toContain("[redacted]");
		expect(result.fixSummary).toContain("[redacted]");
		const stored = JSON.stringify([result.diff, result.explanation, result.fixSummary]);
		expect(stored).not.toContain(SECRET_KEY);
		expect(stored).not.toContain(SECRET_GITHUB_TOKEN);
	});

	it("stores the partial diff and explanation redacted when the finding is still detected", async () => {
		modes = ["secrets-unresolved"];
		const result = await run(request({ providerKey: SECRET_KEY, githubToken: SECRET_GITHUB_TOKEN }));
		expect(result).toMatchObject({ status: "failed", failure: "still-detected" });
		const stored = JSON.stringify([result.partialDiff, result.explanation]);
		expect(stored).toContain("[redacted]");
		expect(stored).not.toContain(SECRET_KEY);
		expect(stored).not.toContain(SECRET_GITHUB_TOKEN);
	});

	it("shows the enrich command in the log while the CLI runs", async () => {
		modes = ["hang"];
		const controller = new AbortController();
		const req = request({ signal: controller.signal });
		const pending = run(req);
		while (!calls.some((call) => call.argv[0] === "enrich")) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect(req.progress.at(-1)?.log).toEqual(
			expect.arrayContaining(["$ trustabl enrich --input finding-2.json --repo repo --apply --diff"])
		);
		controller.abort();
		await pending;
	});

	it("reports a run stopped by the timeout as failed", async () => {
		modes = ["hang"];
		const controller = new AbortController();
		const pending = run(request({ signal: controller.signal }));
		while (!calls.some((call) => call.argv[0] === "enrich")) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		controller.abort(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
		await expect(pending).resolves.toMatchObject({
			status: "failed",
			failure: "error",
			error: SCANNER_ENRICH_TIMED_OUT,
		});
	});

	it("keeps the workspace's own message for a clone failure on the clone step", async () => {
		(createEnrichWorkspace as jest.Mock).mockRejectedValueOnce(new ScannerWorkspaceError(SCANNER_REPO_NOT_FOUND));
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "clone", error: SCANNER_REPO_NOT_FOUND });
		expect(result.steps?.[0].status).toBe("failed");
	});

	it("stores a fixed message for unexpected errors and logs the detail", async () => {
		(createEnrichWorkspace as jest.Mock).mockRejectedValueOnce(
			new Error("tar: /var/folders/abc/openlit-enrich-x/repo: Cannot open")
		);
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "clone", error: SCANNER_ENRICH_CLONE_UNAVAILABLE });
		expect(result.error).not.toContain("/var/folders");
		expect(result.log).toHaveLength(1);
		expect(result.log?.[0]).toContain("Cannot open");
	});

	it("redacts the GitHub token by value from the logged detail", async () => {
		(createEnrichWorkspace as jest.Mock).mockRejectedValueOnce(
			new Error("fetch failed: Authorization Bearer gh-token-value-123 rejected")
		);
		const result = await run(request({ githubToken: "gh-token-value-123" }));
		expect(result.log).toEqual(["fetch failed: Authorization Bearer [redacted] rejected"]);
		expect(JSON.stringify(result)).not.toContain("gh-token-value-123");
	});

	it("does not redact by value when the token is shorter than 8 characters", async () => {
		(createEnrichWorkspace as jest.Mock).mockRejectedValueOnce(
			new Error("database unreachable, key sk-ant-api03-secretsecretsecret1234")
		);
		const result = await run(request({ githubToken: "ab", providerKey: "ab" }));
		expect(result.log?.[0]).toContain("database unreachable");
		expect(result.log?.[0]).not.toContain("[redacted]base");
		expect(JSON.stringify(result)).not.toContain("sk-ant-api03-secretsecretsecret1234");
	});

	it("stores the generic failure message for unexpected errors after the clone step", async () => {
		modes = ["fix"];
		setScannerProcessRunnerForTests({
			run: (input) => {
				if (input.argv[0] === "enrich") throw new Error("spawn /opt/trustabl ENOENT sk-ant-test-key");
				return fakeTrustabl(input);
			},
		});
		const result = await run(request());
		expect(result).toMatchObject({ status: "failed", failure: "error", error: SCANNER_ENRICH_FAILED });
		expect(JSON.stringify(result)).not.toContain("sk-ant-test-key");
		expect(result.log?.some((line) => line.includes("ENOENT"))).toBe(true);
	});

	it("reports progress step by step", async () => {
		const req = request();
		await run(req);
		const running = req.progress.map((snapshot) => snapshot.steps?.find((step) => step.status === "running")?.key);
		expect(running.filter(Boolean)).toEqual(expect.arrayContaining(["clone", "enrich", "recheck"]));
		expect(running.indexOf("enrich")).toBeLessThan(running.indexOf("recheck"));
	});
});

describe("buildTrustablEnrichEnv", () => {
	it("omits the model when the Trustabl default is used", () => {
		const env = buildTrustablEnrichEnv({ home: "/tmp/h", provider: "google", key: "AIza-test" });
		expect(env.GOOGLE_API_KEY).toBe("AIza-test");
		expect(env.TRUSTABL_LLM_MODEL).toBeUndefined();
		expect(env.NO_COLOR).toBe("1");
	});
});
