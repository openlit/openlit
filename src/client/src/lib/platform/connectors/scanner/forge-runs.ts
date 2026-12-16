/**
 * Forge run history lives next to scanner jobs in
 * `connector_instances.metadata.forgeRuns`. Only the single-run endpoint
 * returns SKILL.md content; lists carry summaries. Limits that keep metadata
 * small: at most 10 runs are kept, SKILL.md content stays only on the newest 3
 * runs that have it (and only on the newest run of each repository), and each
 * SKILL.md is capped at 512 KB.
 */

import { randomUUID } from "crypto";
import { parseJsonObject, updateScannerMetadata } from "./metadata";
import { scannerJobRepoKey } from "./job-repos";
import type { ScannerForgeRun } from "./types";
import { SCANNER_FORGE_FAILED, SCANNER_FORGE_RUNNING } from "@/constants/messages/en";

const MAX_FORGE_RUNS = 10;
/** Runs, newest first, that may keep SKILL.md content across all repositories. */
export const MAX_FORGE_RUNS_WITH_CONTENT = 3;
/** Forge times out after 2 minutes; older running entries are left over from a crash. */
const RUNNING_STALE_MS = 5 * 60 * 1000;

export const SCANNER_FORGE_RUN_ID_PATTERN = /^forge:[A-Za-z0-9_-]+$/;

/** Forge failed after its run was recorded; `run` is that recorded failure, without content. */
export class ScannerForgeRunError extends Error {
	constructor(
		message: string,
		readonly run: ScannerForgeRun
	) {
		super(message);
		this.name = "ScannerForgeRunError";
	}
}

export function newScannerForgeRunId(): string {
	return `forge:${randomUUID()}`;
}

export function isScannerForgeRunId(value: string): boolean {
	return SCANNER_FORGE_RUN_ID_PATTERN.test(value);
}

/**
 * Runs saved before the policy source kinds were renamed carry an older name
 * for a scan. Any kind other than "manual" came from a scan, so it reads as one.
 */
function withCurrentPolicySource(run: ScannerForgeRun): ScannerForgeRun {
	const kind: string | undefined = run?.policySource?.kind;
	if (!kind || kind === "scan" || kind === "manual") return run;
	return { ...run, policySource: { ...run.policySource, kind: "scan" } };
}

export function forgeRunsOf(metadata: Record<string, unknown>): ScannerForgeRun[] {
	return Array.isArray(metadata.forgeRuns)
		? (metadata.forgeRuns as ScannerForgeRun[]).map(withCurrentPolicySource)
		: [];
}

export function forgeRunsFromMetadata(raw: string): ScannerForgeRun[] {
	return forgeRunsOf(parseJsonObject(raw));
}

function forgeRepoKey(run: ScannerForgeRun): string {
	return scannerJobRepoKey(run);
}

function isAbandoned(run: ScannerForgeRun, now: number): boolean {
	return run.status === "running" && now - Date.parse(run.startedAt) >= RUNNING_STALE_MS;
}

/** List view of a run: no SKILL.md body, and runs left over from a crash read as failed. */
export function summarizeForgeRun(run: ScannerForgeRun, now = Date.now()): ScannerForgeRun {
	const { content: _content, ...summary } = run;
	return isAbandoned(run, now) ? { ...summary, status: "failed", error: SCANNER_FORGE_FAILED } : summary;
}

function isLive(run: ScannerForgeRun, now: number): boolean {
	return run.status === "running" && !isAbandoned(run, now);
}

export function hasRunningForgeRun(raw: string, now = Date.now()): boolean {
	return forgeRunsFromMetadata(raw).some((run) => isLive(run, now));
}

/** Records a running entry, unless another run is still live. Check and insert are one write. */
export async function reserveScannerForgeRun(instanceId: string, run: ScannerForgeRun): Promise<void> {
	await updateScannerMetadata(instanceId, (metadata) => {
		const current = forgeRunsOf(metadata);
		const now = Date.now();
		if (current.some((item) => isLive(item, now))) throw new Error(SCANNER_FORGE_RUNNING);
		return { ...metadata, category: "scanner", forgeRuns: [run, ...current].slice(0, MAX_FORGE_RUNS) };
	});
}

export async function prependScannerForgeRun(
	instanceId: string,
	run: ScannerForgeRun
): Promise<ScannerForgeRun[]> {
	let next: ScannerForgeRun[] = [];
	await updateScannerMetadata(instanceId, (metadata) => {
		const now = Date.now();
		const repoKey = forgeRepoKey(run);
		const older: ScannerForgeRun[] = forgeRunsOf(metadata)
			.filter((item) => item.id !== run.id && !isAbandoned(item, now))
			.map((item) => {
				if (!run.content || !item.content || forgeRepoKey(item) !== repoKey) return item;
				const { content: _content, ...rest } = item;
				return rest;
			});
		let withContent = 0;
		next = [run, ...older].slice(0, MAX_FORGE_RUNS).map((item): ScannerForgeRun => {
			if (!item.content) return item;
			withContent += 1;
			if (withContent <= MAX_FORGE_RUNS_WITH_CONTENT) return item;
			const { content: _content, ...rest } = item;
			return rest;
		});
		return { ...metadata, category: "scanner", forgeRuns: next };
	});
	return next;
}
