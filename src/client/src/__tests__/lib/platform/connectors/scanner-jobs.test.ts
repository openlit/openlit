const mockRows = new Map<string, { id: string; metadata: string }>();

function pause(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		connectorInstance: {
			// The pauses widen the read-modify-write window between two writers.
			findFirst: jest.fn(async ({ where }: { where: { id: string } }) => {
				const row = mockRows.get(where.id);
				await pause(5);
				return row ? { ...row } : null;
			}),
			// Conditional write: only lands when the stored metadata is still the one read.
			updateMany: jest.fn(
				async ({ where, data }: { where: { id: string; metadata?: string }; data: { metadata: string } }) => {
					await pause(5);
					const row = mockRows.get(where.id);
					if (!row || (where.metadata !== undefined && row.metadata !== where.metadata)) return { count: 0 };
					mockRows.set(where.id, { ...row, ...data });
					return { count: 1 };
				}
			),
		},
	},
}));

import { hasRunningScannerJob, prependScannerJob, startScannerJob } from "@/lib/platform/connectors/scanner/jobs";
import type { ScannerJob } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_CONNECTOR_NOT_FOUND, SCANNER_JOB_RUNNING } from "@/constants/messages/en";

const ID = "scanner:1";

function job(id: string, status: ScannerJob["status"], startedAt = new Date().toISOString()): ScannerJob {
	return { id, status, target: "https://github.com/acme/app", startedAt };
}

const SIXTEEN_MINUTES_AGO = () => new Date(Date.now() - 16 * 60 * 1000).toISOString();

function seed(jobs: ScannerJob[]) {
	mockRows.set(ID, { id: ID, metadata: JSON.stringify({ category: "scanner", other: 1, jobs }) });
}

function stored(): { jobs: ScannerJob[]; other?: number } {
	return JSON.parse(mockRows.get(ID)!.metadata);
}

describe("scanner jobs", () => {
	beforeEach(() => mockRows.clear());

	it("starts one scan when two start at the same time", async () => {
		seed([job("job:old", "succeeded")]);
		const results = await Promise.allSettled([
			startScannerJob(ID, job("job:a", "running")),
			startScannerJob(ID, job("job:b", "running")),
		]);
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const rejected = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
		expect(rejected.reason.message).toBe(SCANNER_JOB_RUNNING);
		expect(stored().jobs.filter((item) => item.status === "running")).toHaveLength(1);
		expect(stored().jobs.map((item) => item.id)).toContain("job:old");
	});

	it("refuses to start while a scan is running", async () => {
		seed([job("job:a", "running")]);
		await expect(startScannerJob(ID, job("job:b", "running"))).rejects.toThrow(SCANNER_JOB_RUNNING);
		expect(stored().jobs.map((item) => item.id)).toEqual(["job:a"]);
	});

	it("refuses to start a scan for a deleted connector", async () => {
		await expect(startScannerJob(ID, job("job:a", "running"))).rejects.toThrow(SCANNER_CONNECTOR_NOT_FOUND);
	});

	it("starts a scan when the running job is stale and drops it", async () => {
		seed([job("job:stuck", "running", SIXTEEN_MINUTES_AGO())]);
		await startScannerJob(ID, job("job:b", "running"));
		expect(stored().jobs.map((item) => [item.id, item.status])).toEqual([["job:b", "running"]]);
	});

	it("treats only a recent running job as running", () => {
		const raw = (startedAt: string) => JSON.stringify({ jobs: [job("job:a", "running", startedAt)] });
		expect(hasRunningScannerJob(raw(new Date().toISOString()))).toBe(true);
		expect(hasRunningScannerJob(raw(SIXTEEN_MINUTES_AGO()))).toBe(false);
		expect(hasRunningScannerJob(raw("not a date"))).toBe(false);
	});

	it("replaces the running entry with the finished job and keeps other metadata", async () => {
		seed([job("job:a", "running"), job("job:old", "succeeded")]);
		const next = await prependScannerJob(ID, job("job:a", "succeeded"));
		expect(next.map((item) => [item.id, item.status])).toEqual([
			["job:a", "succeeded"],
			["job:old", "succeeded"],
		]);
		expect(stored().jobs).toEqual(next);
		expect(stored().other).toBe(1);
	});

	it("drops stale running entries when a job finishes", async () => {
		seed([job("job:stale", "running")]);
		await prependScannerJob(ID, job("job:a", "failed"));
		expect(stored().jobs.map((item) => item.id)).toEqual(["job:a"]);
	});

	it("keeps the 20 newest jobs", async () => {
		seed(Array.from({ length: 20 }, (_, index) => job(`job:${index}`, "succeeded")));
		const next = await prependScannerJob(ID, job("job:new", "succeeded"));
		expect(next).toHaveLength(20);
		expect(next[0].id).toBe("job:new");
		expect(next.map((item) => item.id)).not.toContain("job:19");
	});
});
