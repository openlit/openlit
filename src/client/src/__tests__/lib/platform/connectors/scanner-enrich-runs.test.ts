const mockRows = new Map<string, { id: string; metadata: string }>();

function pause(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		connectorInstance: {
			findFirst: jest.fn(async ({ where }: { where: { id: string } }) => {
				const row = mockRows.get(where.id);
				await pause(3);
				return row ? { ...row } : null;
			}),
			update: jest.fn(async ({ where, data }: { where: { id: string }; data: { metadata: string } }) => {
				await pause(3);
				const next = { ...(mockRows.get(where.id) as { id: string; metadata: string }), ...data };
				mockRows.set(where.id, next);
				return next;
			}),
			updateMany: jest.fn(
				async ({ where, data }: { where: { id: string; metadata?: string }; data: { metadata: string } }) => {
					await pause(3);
					const row = mockRows.get(where.id);
					if (!row || (where.metadata !== undefined && row.metadata !== where.metadata)) return { count: 0 };
					mockRows.set(where.id, { ...row, ...data });
					return { count: 1 };
				}
			),
		},
	},
}));

import {
	enrichRunsFromMetadata,
	MAX_ENRICH_RUNS,
	MAX_LOG_LINE_CHARS,
	MAX_RUN_BYTES,
	readScannerEnrichRun,
	removeScannerEnrichRun,
	reserveScannerEnrichRun,
	settleStaleEnrichRun,
	updateScannerEnrichRun,
} from "@/lib/platform/connectors/scanner/enrich-runs";
import { ENRICH_RUN_TIMEOUT_MS } from "@/lib/platform/connectors/scanner/enrich-params";
import { jobsFromMetadata, prependScannerJob } from "@/lib/platform/connectors/scanner/jobs";
import type { ScannerEnrichRun } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_ENRICH_INTERRUPTED, SCANNER_ENRICH_RUNNING } from "@/constants/messages/en";

const ID = "scanner:1";

function makeRun(id: string, overrides: Partial<ScannerEnrichRun> = {}): ScannerEnrichRun {
	return {
		id,
		status: "running",
		jobId: "job:1",
		alertNumber: 4,
		findingKey: "CSDK-101|a.py|tool|agent",
		ruleId: "CSDK-101",
		target: "https://github.com/acme/agents",
		provider: "anthropic",
		attempts: 1,
		attempt: 0,
		recheck: true,
		steps: [],
		startedAt: new Date().toISOString(),
		...overrides,
	};
}

const stored = () => enrichRunsFromMetadata(mockRows.get(ID)!.metadata);

beforeEach(() => {
	mockRows.clear();
	mockRows.set(ID, { id: ID, metadata: JSON.stringify({ category: "scanner", jobs: [] }) });
});

describe("enrich run persistence", () => {
	it("stores runs newest first and updates a run by id", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a"));
		await updateScannerEnrichRun(ID, makeRun("enrich:a", { status: "failed" }));
		await reserveScannerEnrichRun(ID, makeRun("enrich:b"));
		await updateScannerEnrichRun(ID, makeRun("enrich:b", { status: "succeeded" }));
		expect(stored().map((run) => [run.id, run.status])).toEqual([
			["enrich:b", "succeeded"],
			["enrich:a", "failed"],
		]);
	});

	it("keeps the last runs only and caps diffs and logs", async () => {
		for (let index = 0; index < MAX_ENRICH_RUNS + 3; index += 1) {
			await reserveScannerEnrichRun(ID, makeRun(`enrich:${index}`, { alertNumber: index, status: "succeeded" }));
		}
		await reserveScannerEnrichRun(
			ID,
			makeRun("enrich:big", {
				diff: "x".repeat(300_000),
				partialDiff: "y".repeat(300_000),
				log: Array.from({ length: 300 }, (_, index) => `line ${index}`),
			})
		);
		const runs = stored();
		expect(runs).toHaveLength(MAX_ENRICH_RUNS);
		expect(runs[0].diff).toHaveLength(50_000);
		expect(runs[0].partialDiff).toHaveLength(50_000);
		expect(runs[0].log).toHaveLength(200);
		expect(runs[0].log?.[199]).toBe("line 299");
	});

	it("truncates each log line to MAX_LOG_LINE_CHARS", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a", { log: ["short", "z".repeat(10_000)] }));
		const log = stored()[0].log as string[];
		expect(log[0]).toBe("short");
		expect(log[1]).toHaveLength(MAX_LOG_LINE_CHARS);
	});

	it("keeps a saved run under MAX_RUN_BYTES", async () => {
		const huge = makeRun("enrich:big", {
			log: Array.from({ length: 5 }, (_, index) => `${index}`.repeat(100_000)),
			explanation: "e".repeat(300_000),
		});
		await reserveScannerEnrichRun(ID, huge);
		const bytes = (run: ScannerEnrichRun) => Buffer.byteLength(JSON.stringify(run));
		expect(bytes(stored()[0])).toBeLessThanOrEqual(MAX_RUN_BYTES);
		await updateScannerEnrichRun(ID, { ...huge, diff: "d".repeat(300_000), partialDiff: "p".repeat(300_000) });
		expect(bytes(stored()[0])).toBeLessThanOrEqual(MAX_RUN_BYTES);
	});

	it("keeps the byte cap for multi-byte text and other free-text fields", async () => {
		await reserveScannerEnrichRun(
			ID,
			makeRun("enrich:wide", {
				log: Array.from({ length: 200 }, () => "\u00e9\"".repeat(1_000)),
				explanation: "\u4e2d".repeat(100_000),
				diff: "\n".repeat(50_000),
				fixSummary: "f".repeat(400_000),
				error: "x".repeat(400_000),
				steps: [{ key: "clone", status: "failed", detail: "s".repeat(400_000) }] as ScannerEnrichRun["steps"],
			})
		);
		expect(Buffer.byteLength(JSON.stringify(stored()[0]))).toBeLessThanOrEqual(MAX_RUN_BYTES);
	});

	it("stores a run that has no steps", async () => {
		const { steps: _steps, ...withoutSteps } = makeRun("enrich:nosteps", { explanation: "why" });
		await expect(
			reserveScannerEnrichRun(ID, withoutSteps as unknown as ScannerEnrichRun)
		).resolves.toBeUndefined();
		expect(stored()[0].id).toBe("enrich:nosteps");
		expect(stored()[0].explanation).toBe("why");
	});

	it("keeps a small run unchanged", async () => {
		const small = makeRun("enrich:small", {
			explanation: "why",
			diff: "--- a\n+++ b\n",
			partialDiff: "-x\n+y\n",
			log: ["$ trustabl enrich", "done"],
			fixSummary: "fixed",
		});
		await reserveScannerEnrichRun(ID, small);
		expect(stored()[0]).toEqual(small);
	});

	it("keeps the diff and log only on the latest run of a finding", async () => {
		const output = { diff: "--- a\n+++ b\n", partialDiff: "-x\n+y\n", log: ["$ trustabl enrich"] };
		await reserveScannerEnrichRun(ID, makeRun("enrich:old", { ...output, status: "failed" }));
		await reserveScannerEnrichRun(ID, makeRun("enrich:other", { ...output, alertNumber: 9, status: "failed" }));
		await reserveScannerEnrichRun(ID, makeRun("enrich:new"));
		const [latest, other, old] = stored();
		expect(latest.id).toBe("enrich:new");
		expect(other).toMatchObject(output);
		expect(old).toMatchObject({ id: "enrich:old", status: "failed" });
		expect(old).not.toHaveProperty("diff");
		expect(old).not.toHaveProperty("partialDiff");
		expect(old).not.toHaveProperty("log");
	});

	it("removes a finished run", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a", { status: "succeeded" }));
		await removeScannerEnrichRun(ID, "enrich:a");
		expect(stored()).toEqual([]);
	});

	it("refuses to remove a running run", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a"));
		await expect(removeScannerEnrichRun(ID, "enrich:a")).rejects.toThrow(SCANNER_ENRICH_RUNNING);
		expect(stored()).toHaveLength(1);
	});

	it("concurrent scan job and enrich run updates both survive", async () => {
		await Promise.all([
			prependScannerJob(ID, { id: "job:2", status: "succeeded", target: "t", startedAt: "now" }),
			reserveScannerEnrichRun(ID, makeRun("enrich:a")),
		]);
		const metadata = mockRows.get(ID)!.metadata;
		expect(jobsFromMetadata(metadata).map((job) => job.id)).toEqual(["job:2"]);
		expect(enrichRunsFromMetadata(metadata).map((run) => run.id)).toEqual(["enrich:a"]);
	});
});

describe("enrich run claims", () => {
	const old = new Date(Date.now() - ENRICH_RUN_TIMEOUT_MS - 60_000).toISOString();

	it("refuses a second run while the stored one is running", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a"));
		await expect(reserveScannerEnrichRun(ID, makeRun("enrich:b"))).rejects.toThrow(SCANNER_ENRICH_RUNNING);
		expect(stored().map((run) => run.id)).toEqual(["enrich:a"]);
	});

	it("claims only one of two simultaneous reservations", async () => {
		const results = await Promise.allSettled([
			reserveScannerEnrichRun(ID, makeRun("enrich:a")),
			reserveScannerEnrichRun(ID, makeRun("enrich:b")),
		]);
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(stored()).toHaveLength(1);
	});

	it("does not let an interrupted run block a new one", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a", { startedAt: old }));
		await reserveScannerEnrichRun(ID, makeRun("enrich:b"));
		expect(stored().map((run) => run.id)).toEqual(["enrich:b", "enrich:a"]);
	});

	it("does not bring back a discarded run", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a", { status: "succeeded" }));
		await removeScannerEnrichRun(ID, "enrich:a");
		await expect(updateScannerEnrichRun(ID, makeRun("enrich:a", { status: "succeeded" }))).resolves.toBe(false);
		expect(stored()).toEqual([]);
	});

	it("does not overwrite a run that was cancelled elsewhere", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a"));
		await updateScannerEnrichRun(ID, makeRun("enrich:a", { status: "cancelled" }));
		await expect(updateScannerEnrichRun(ID, makeRun("enrich:a", { status: "succeeded" }))).resolves.toBe(false);
		expect(stored()[0].status).toBe("cancelled");
	});

	it("reads one stored run", async () => {
		await reserveScannerEnrichRun(ID, makeRun("enrich:a"));
		await expect(readScannerEnrichRun(ID, "enrich:a")).resolves.toMatchObject({ status: "running" });
		await expect(readScannerEnrichRun(ID, "enrich:missing")).resolves.toBeNull();
	});
});

describe("settleStaleEnrichRun", () => {
	const old = new Date(Date.now() - ENRICH_RUN_TIMEOUT_MS - 60_000).toISOString();

	it("stale running run is reported as interrupted", () => {
		expect(settleStaleEnrichRun(makeRun("enrich:a", { startedAt: old }), false)).toMatchObject({
			status: "failed",
			failure: "interrupted",
			error: SCANNER_ENRICH_INTERRUPTED,
		});
	});

	it("leaves active, recent, and finished runs alone", () => {
		const active = makeRun("enrich:a", { startedAt: old });
		expect(settleStaleEnrichRun(active, true)).toBe(active);
		const recent = makeRun("enrich:b");
		expect(settleStaleEnrichRun(recent, false)).toBe(recent);
		const done = makeRun("enrich:c", { status: "succeeded", startedAt: old });
		expect(settleStaleEnrichRun(done, false)).toBe(done);
	});
});
