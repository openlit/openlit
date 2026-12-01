/**
 * Enrich runs stored in scanner connector metadata.
 *
 * The stored run is the shared state between server processes: a start claims
 * the connector by inserting a running run in the same write that checks for
 * one, and the run's owner only writes while the stored run is still running,
 * so a cancel or discard handled by another process is never overwritten.
 */

import { SCANNER_ENRICH_INTERRUPTED, SCANNER_ENRICH_RUNNING } from "@/constants/messages/en";
import prisma from "@/lib/prisma";
import { ENRICH_RUN_TIMEOUT_MS } from "./enrich-params";
import { parseJsonObject, updateScannerMetadata } from "./metadata";
import type { ScannerEnrichRun } from "./types";

export const MAX_ENRICH_RUNS = 10;
const MAX_DIFF_CHARS = 50_000;
const MAX_LOG_LINES = 200;

export function enrichRunsFromMetadata(raw: string): ScannerEnrichRun[] {
	const metadata = parseJsonObject(raw);
	return Array.isArray(metadata.enrichRuns) ? (metadata.enrichRuns as ScannerEnrichRun[]) : [];
}

function runsOf(metadata: Record<string, unknown>): ScannerEnrichRun[] {
	return Array.isArray(metadata.enrichRuns) ? (metadata.enrichRuns as ScannerEnrichRun[]) : [];
}

function capRun(run: ScannerEnrichRun): ScannerEnrichRun {
	return {
		...run,
		diff: run.diff?.slice(0, MAX_DIFF_CHARS),
		partialDiff: run.partialDiff?.slice(0, MAX_DIFF_CHARS),
		log: run.log?.slice(-MAX_LOG_LINES),
	};
}

/** Only the latest run of a finding is shown, so older ones keep their summary only. */
function summarizeOlderRun(run: ScannerEnrichRun): ScannerEnrichRun {
	const { diff: _diff, partialDiff: _partialDiff, log: _log, ...summary } = run;
	return summary;
}

function isLive(run: ScannerEnrichRun): boolean {
	return settleStaleEnrichRun(run, false).status === "running";
}

/**
 * Records a new running run, refusing when another run on the connector is
 * still running, in one conditional write.
 */
export async function reserveScannerEnrichRun(instanceId: string, run: ScannerEnrichRun): Promise<void> {
	await updateScannerMetadata(instanceId, (metadata) => {
		const runs = runsOf(metadata);
		if (runs.some(isLive)) throw new Error(SCANNER_ENRICH_RUNNING);
		const sameFinding = (item: ScannerEnrichRun) =>
			item.jobId === run.jobId && item.alertNumber === run.alertNumber;
		return {
			...metadata,
			enrichRuns: [
				capRun(run),
				...runs
					.filter((item) => item.id !== run.id)
					.map((item) => (sameFinding(item) ? summarizeOlderRun(item) : item)),
			].slice(0, MAX_ENRICH_RUNS),
		};
	});
}

/**
 * Replaces a stored run while it is still running. Returns false when the run
 * was cancelled, finished or discarded elsewhere, and writes nothing then.
 */
export async function updateScannerEnrichRun(instanceId: string, run: ScannerEnrichRun): Promise<boolean> {
	let written = false;
	await updateScannerMetadata(instanceId, (metadata) => {
		const runs = runsOf(metadata);
		written = runs.some((item) => item.id === run.id && item.status === "running");
		if (!written) return metadata;
		return {
			...metadata,
			enrichRuns: runs.map((item) => (item.id === run.id ? capRun(run) : item)),
		};
	});
	return written;
}

export async function readScannerEnrichRun(
	instanceId: string,
	runId: string
): Promise<ScannerEnrichRun | null> {
	const row = await prisma.connectorInstance.findFirst({
		where: { id: instanceId },
		select: { metadata: true },
	});
	return enrichRunsFromMetadata(row?.metadata || "{}").find((item) => item.id === runId) || null;
}

/** Removes a run unless it is still running. */
export async function removeScannerEnrichRun(instanceId: string, runId: string): Promise<void> {
	await updateScannerMetadata(instanceId, (metadata) => {
		const runs = runsOf(metadata);
		if (runs.some((item) => item.id === runId && isLive(item))) throw new Error(SCANNER_ENRICH_RUNNING);
		return { ...metadata, enrichRuns: runs.filter((item) => item.id !== runId) };
	});
}

/**
 * A run still marked running but owned by no live process (server restart)
 * is reported as interrupted once it is older than the run timeout.
 */
export function settleStaleEnrichRun(
	run: ScannerEnrichRun,
	active: boolean,
	now = Date.now()
): ScannerEnrichRun {
	if (run.status !== "running" || active) return run;
	if (now - Date.parse(run.startedAt) < ENRICH_RUN_TIMEOUT_MS) return run;
	return { ...run, status: "failed", failure: "interrupted", error: SCANNER_ENRICH_INTERRUPTED };
}
