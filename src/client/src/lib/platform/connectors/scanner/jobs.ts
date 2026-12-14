import { SCANNER_JOB_RUNNING } from "@/constants/messages/en";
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

/**
 * Records a new running scan, refusing when one is already running. The check
 * and the write are one metadata update, so two starts at once give one scan.
 */
export async function startScannerJob(
	instanceId: string,
	job: ScannerJob
): Promise<ScannerJob[]> {
	let next: ScannerJob[] = [];
	await updateScannerMetadata(instanceId, (metadata) => {
		const jobs = jobsOf(metadata);
		if (jobs.some((item) => item.status === "running")) throw new Error(SCANNER_JOB_RUNNING);
		next = [summarizeJob(job), ...jobs.filter((item) => item.id !== job.id)].slice(0, MAX_JOBS);
		return { ...metadata, category: "scanner", jobs: next };
	});
	return next;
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
