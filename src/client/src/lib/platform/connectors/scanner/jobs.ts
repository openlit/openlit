import type { ScannerJob } from "./types";
import { summarizeJob } from "./report";
import { parseJsonObject, updateScannerMetadata } from "./metadata";

export { parseJsonObject };

const MAX_JOBS = 20;

export function jobsOf(metadata: Record<string, unknown>): ScannerJob[] {
	return Array.isArray(metadata.jobs) ? (metadata.jobs as ScannerJob[]) : [];
}

export function jobsFromMetadata(raw: string): ScannerJob[] {
	return jobsOf(parseJsonObject(raw));
}

export function hasRunningScannerJob(raw: string): boolean {
	return jobsFromMetadata(raw).some((job) => job.status === "running");
}

export async function recordScannerJobs(
	instanceId: string,
	jobs: ScannerJob[]
): Promise<void> {
	await updateScannerMetadata(instanceId, (metadata) => ({
		...metadata,
		category: "scanner",
		jobs: jobs.map(summarizeJob).slice(0, MAX_JOBS),
	}));
}

export async function prependScannerJob(
	instanceId: string,
	job: ScannerJob
): Promise<ScannerJob[]> {
	let next: ScannerJob[] = [];
	await updateScannerMetadata(instanceId, (metadata) => {
		const withoutStale = jobsOf(metadata).filter((item) => {
			if (item.id === job.id) return false;
			if (job.status !== "running" && item.status === "running") return false;
			return true;
		});
		next = [summarizeJob(job), ...withoutStale].slice(0, MAX_JOBS);
		return { ...metadata, category: "scanner", jobs: next };
	});
	return next;
}
