import { SCANNER_CONNECTOR_NOT_FOUND, SCANNER_JOB_RUNNING } from "@/constants/messages/en";
import type { ScannerJob } from "./types";
import { summarizeJob } from "./report";
import { parseJsonObject, updateScannerMetadata } from "./metadata";

const MAX_JOBS = 20;
// The CLI is killed after 8 minutes, so a scan still "running" after 15 was
// left behind by a crash or a failed save and must not block new scans.
const STALE_RUNNING_MS = 15 * 60 * 1000;

export function jobsOf(metadata: Record<string, unknown>): ScannerJob[] {
	return Array.isArray(metadata.jobs) ? (metadata.jobs as ScannerJob[]) : [];
}

export function jobsFromMetadata(raw: string): ScannerJob[] {
	return jobsOf(parseJsonObject(raw));
}

// A running entry without a readable start time counts as stale, so it cannot block scans forever.
function isLiveRunningJob(job: ScannerJob, now = Date.now()): boolean {
	const startedAt = Date.parse(job.startedAt);
	return job.status === "running" && Number.isFinite(startedAt) && now - startedAt <= STALE_RUNNING_MS;
}

export function hasRunningScannerJob(raw: string): boolean {
	return jobsFromMetadata(raw).some((job) => isLiveRunningJob(job));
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
	const saved = await updateScannerMetadata(instanceId, (metadata) => {
		const jobs = jobsOf(metadata);
		if (jobs.some((item) => isLiveRunningJob(item))) throw new Error(SCANNER_JOB_RUNNING);
		const kept = jobs.filter((item) => item.id !== job.id && item.status !== "running");
		next = [summarizeJob(job), ...kept].slice(0, MAX_JOBS);
		return { ...metadata, category: "scanner", jobs: next };
	});
	if (!saved) throw new Error(SCANNER_CONNECTOR_NOT_FOUND);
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
