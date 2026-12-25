// One in-memory connector row. `updateMany` only writes when every `where` field matches,
// like the conditional UPDATE the metadata writers rely on.
const store: { row: { id: string; metadata: string } | null } = { row: null };
// Runs once before the next read returns, to replay a write from another request.
let beforeNextRead: (() => void) | undefined;
const mockFindFirst = jest.fn(async () => {
	const snapshot = store.row ? { metadata: store.row.metadata } : null;
	const hook = beforeNextRead;
	beforeNextRead = undefined;
	hook?.();
	return snapshot;
});
const mockUpdateMany = jest.fn(
	async ({ where, data }: { where: { id: string; metadata?: string }; data: { metadata: string } }) => {
		const row = store.row;
		if (!row || row.id !== where.id) return { count: 0 };
		if (where.metadata !== undefined && row.metadata !== where.metadata) return { count: 0 };
		row.metadata = data.metadata;
		return { count: 1 };
	}
);

jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		connectorInstance: {
			findFirst: (...a: unknown[]) => mockFindFirst(...(a as [])),
			updateMany: (...a: unknown[]) => mockUpdateMany(...(a as [never])),
		},
	},
}));

import {
	forgeRunsFromMetadata,
	hasRunningForgeRun,
	isScannerForgeRunId,
	prependScannerForgeRun,
	reserveScannerForgeRun,
	summarizeForgeRun,
} from "@/lib/platform/connectors/scanner/forge-runs";
import { prependScannerJob } from "@/lib/platform/connectors/scanner/jobs";
import type { ScannerForgeRun, ScannerJob } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_FORGE_FAILED, SCANNER_FORGE_RUNNING } from "@/constants/messages/en";

function run(over: Partial<ScannerForgeRun> = {}): ScannerForgeRun {
	return {
		id: "forge:1",
		status: "succeeded",
		target: "https://github.com/acme/agent",
		policies: ["mcp"],
		policySource: { kind: "manual" },
		fileName: "SKILL.md",
		startedAt: new Date().toISOString(),
		content: "# skill",
		...over,
	};
}

function seedMetadata(metadata: Record<string, unknown>) {
	store.row = { id: "scanner:1", metadata: JSON.stringify(metadata) };
}

function storedMetadata(): Record<string, unknown> {
	return JSON.parse(store.row?.metadata || "{}");
}

const ABANDONED_AT = new Date(Date.now() - 10 * 60 * 1000).toISOString();

beforeEach(() => {
	jest.clearAllMocks();
	store.row = null;
	beforeNextRead = undefined;
});

describe("forge run metadata", () => {
	it("reads runs and tolerates missing or malformed metadata", () => {
		expect(forgeRunsFromMetadata(JSON.stringify({ forgeRuns: [run()] }))).toHaveLength(1);
		expect(forgeRunsFromMetadata('{"jobs":[]}')).toEqual([]);
		expect(forgeRunsFromMetadata("{bad")).toEqual([]);
		expect(forgeRunsFromMetadata('{"forgeRuns":"nope"}')).toEqual([]);
	});

	it("reads a stored run whose policy source kind is analyzer as scan", () => {
		const scannedAt = "2026-11-09T10:45:45.000Z";
		const legacy = { ...run(), policySource: { kind: "analyzer", jobId: "job:1", scannedAt } };
		const manual = run({ id: "forge:2" });
		const [read, kept] = forgeRunsFromMetadata(JSON.stringify({ forgeRuns: [legacy, manual] }));
		expect(read.policySource).toEqual({ kind: "scan", jobId: "job:1", scannedAt });
		expect(read).toMatchObject({ id: "forge:1", content: "# skill" });
		expect(kept.policySource).toEqual({ kind: "manual" });
	});

	it("summaries never carry skill content", () => {
		expect(summarizeForgeRun(run())).not.toHaveProperty("content");
		expect(summarizeForgeRun(run()).id).toBe("forge:1");
	});

	it("summaries report abandoned running runs as failed", () => {
		const now = Date.parse("2026-11-10T12:00:00.000Z");
		const recent = run({ status: "running", startedAt: "2026-11-10T11:59:00.000Z" });
		const abandoned = run({ status: "running", startedAt: "2026-11-10T11:50:00.000Z" });
		expect(summarizeForgeRun(recent, now).status).toBe("running");
		expect(summarizeForgeRun(abandoned, now)).toMatchObject({
			status: "failed",
			error: SCANNER_FORGE_FAILED,
		});
	});

	it("validates run ids", () => {
		expect(isScannerForgeRunId("forge:abc-123")).toBe(true);
		expect(isScannerForgeRunId("job:abc")).toBe(false);
		expect(isScannerForgeRunId("forge:../x")).toBe(false);
	});

	it("treats only recent running runs as running", () => {
		const now = Date.parse("2026-11-10T12:00:00.000Z");
		const recent = run({ status: "running", startedAt: "2026-11-10T11:59:00.000Z" });
		const abandoned = run({ status: "running", startedAt: "2026-11-10T11:50:00.000Z" });
		expect(hasRunningForgeRun(JSON.stringify({ forgeRuns: [recent] }), now)).toBe(true);
		expect(hasRunningForgeRun(JSON.stringify({ forgeRuns: [abandoned] }), now)).toBe(false);
		expect(hasRunningForgeRun("{}", now)).toBe(false);
	});
});

describe("prependScannerForgeRun", () => {
	it("keeps jobs, replaces the running entry, and caps history at 10", async () => {
		const existing = Array.from({ length: 10 }, (_, i) =>
			run({ id: `forge:old${i}`, target: `https://github.com/acme/repo${i}` })
		);
		seedMetadata({
			category: "scanner",
			jobs: [{ id: "job:1" }],
			forgeRuns: [run({ id: "forge:new", status: "running", content: undefined }), ...existing],
		});
		const next = await prependScannerForgeRun("scanner:1", run({ id: "forge:new" }));
		const stored = storedMetadata();
		expect(stored.jobs).toEqual([{ id: "job:1" }]);
		expect(stored.forgeRuns).toEqual(next);
		expect(next).toHaveLength(10);
		expect(next[0]).toMatchObject({ id: "forge:new", status: "succeeded", content: "# skill" });
		expect(next.filter((item) => item.id === "forge:new")).toHaveLength(1);
	});

	it("drops abandoned running entries once a run finishes", async () => {
		seedMetadata({ forgeRuns: [run({ id: "forge:stuck", status: "running", startedAt: ABANDONED_AT })] });
		const next = await prependScannerForgeRun("scanner:1", run({ id: "forge:done" }));
		expect(next.map((item) => item.id)).toEqual(["forge:done"]);
	});

	it("keeps another run that is still running when a run finishes", async () => {
		seedMetadata({ forgeRuns: [run({ id: "forge:other", status: "running", content: undefined })] });
		const next = await prependScannerForgeRun("scanner:1", run({ id: "forge:done" }));
		expect(next.map((item) => item.id)).toEqual(["forge:done", "forge:other"]);
	});

	it("keeps skill content only on the newest succeeded run of each repository", async () => {
		seedMetadata({
			forgeRuns: [
				run({ id: "forge:same", content: "# old" }),
				run({ id: "forge:other", target: "https://github.com/acme/other", content: "# other" }),
			],
		});
		const next = await prependScannerForgeRun(
			"scanner:1",
			run({ id: "forge:new", target: "https://github.com/acme/agent.git", content: "# new" })
		);
		expect(next.map((item) => [item.id, item.content])).toEqual([
			["forge:new", "# new"],
			["forge:same", undefined],
			["forge:other", "# other"],
		]);
	});

	it("keeps SKILL.md content on at most three runs across repositories", async () => {
		seedMetadata({});
		for (const repo of ["a", "b", "c", "d"]) {
			await prependScannerForgeRun(
				"scanner:1",
				run({ id: `forge:${repo}`, target: `https://github.com/acme/${repo}`, content: `# ${repo}` })
			);
		}
		const stored = storedMetadata().forgeRuns as ScannerForgeRun[];
		expect(stored.map((item) => [item.id, item.content])).toEqual([
			["forge:d", "# d"],
			["forge:c", "# c"],
			["forge:b", "# b"],
			["forge:a", undefined],
		]);
	});

	it("keeps older skill content when the new run failed", async () => {
		seedMetadata({ forgeRuns: [run({ id: "forge:ok", content: "# ok" })] });
		const next = await prependScannerForgeRun(
			"scanner:1",
			run({ id: "forge:bad", status: "failed", content: undefined, error: "boom" })
		);
		expect(next[1]).toMatchObject({ id: "forge:ok", content: "# ok" });
	});

	it("keeps an Analyzer job written between its read and its write", async () => {
		seedMetadata({ category: "scanner", jobs: [] });
		beforeNextRead = () => {
			seedMetadata({ category: "scanner", jobs: [{ id: "job:concurrent" }] });
		};
		await prependScannerForgeRun("scanner:1", run({ id: "forge:done" }));
		expect(storedMetadata().jobs).toEqual([{ id: "job:concurrent" }]);
		expect((storedMetadata().forgeRuns as ScannerForgeRun[]).map((item) => item.id)).toEqual([
			"forge:done",
		]);
	});

	it("does nothing when the connector is gone", async () => {
		await prependScannerForgeRun("scanner:1", run());
		expect(mockUpdateMany).not.toHaveBeenCalled();
	});
});

describe("reserveScannerForgeRun", () => {
	it("records the running entry", async () => {
		seedMetadata({ jobs: [{ id: "job:1" }] });
		await reserveScannerForgeRun("scanner:1", run({ id: "forge:a", status: "running", content: undefined }));
		expect(storedMetadata()).toMatchObject({
			category: "scanner",
			jobs: [{ id: "job:1" }],
			forgeRuns: [{ id: "forge:a", status: "running" }],
		});
	});

	it("lets only one of two simultaneous runs start", async () => {
		seedMetadata({ forgeRuns: [] });
		const results = await Promise.allSettled([
			reserveScannerForgeRun("scanner:1", run({ id: "forge:a", status: "running", content: undefined })),
			reserveScannerForgeRun("scanner:1", run({ id: "forge:b", status: "running", content: undefined })),
		]);
		expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
		expect(rejected.reason).toEqual(new Error(SCANNER_FORGE_RUNNING));
		expect(storedMetadata().forgeRuns).toHaveLength(1);
	});

	it("starts when the only running entry is abandoned", async () => {
		seedMetadata({ forgeRuns: [run({ id: "forge:stuck", status: "running", startedAt: ABANDONED_AT })] });
		await expect(
			reserveScannerForgeRun("scanner:1", run({ id: "forge:a", status: "running", content: undefined }))
		).resolves.toBeUndefined();
	});
});

describe("prependScannerJob", () => {
	it("keeps a Forge run written between its read and its write", async () => {
		seedMetadata({ category: "scanner", jobs: [] });
		beforeNextRead = () => {
			seedMetadata({ category: "scanner", jobs: [], forgeRuns: [run({ id: "forge:concurrent" })] });
		};
		const job = { id: "job:1", status: "running", target: "t", startedAt: "now" } as ScannerJob;
		await prependScannerJob("scanner:1", job);
		expect((storedMetadata().forgeRuns as ScannerForgeRun[]).map((item) => item.id)).toEqual([
			"forge:concurrent",
		]);
		expect((storedMetadata().jobs as ScannerJob[]).map((item) => item.id)).toEqual(["job:1"]);
	});
});
