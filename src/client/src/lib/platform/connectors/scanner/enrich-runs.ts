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
export const MAX_LOG_LINE_CHARS = 2_000;
export const MAX_RUN_BYTES = 256 * 1024;

export function enrichRunsFromMetadata(raw: string): ScannerEnrichRun[] {
	const metadata = parseJsonObject(raw);
	return Array.isArray(metadata.enrichRuns) ? (metadata.enrichRuns as ScannerEnrichRun[]) : [];
}

function runsOf(metadata: Record<string, unknown>): ScannerEnrichRun[] {
	return Array.isArray(metadata.enrichRuns) ? (metadata.enrichRuns as ScannerEnrichRun[]) : [];
}

const byteSize = (run: ScannerEnrichRun) => Buffer.byteLength(JSON.stringify(run));

/** Cuts a string by at least `overflow` characters, which is at least `overflow` serialised bytes. */
const cutText = (text: string, overflow: number) => text.slice(0, Math.max(0, text.length - overflow));

/**
 * Bounds one stored run: each log line, the diff and line counts, and the
 * whole serialised run. Over the byte cap it drops the oldest log lines, then
 * trims the explanation, partial diff and diff, then the remaining free text.
 */
function capRun(run: ScannerEnrichRun): ScannerEnrichRun {
	const capped: ScannerEnrichRun = {
		...run,
		diff: run.diff?.slice(0, MAX_DIFF_CHARS),
		partialDiff: run.partialDiff?.slice(0, MAX_DIFF_CHARS),
		log: run.log?.slice(-MAX_LOG_LINES).map((line) => line.slice(0, MAX_LOG_LINE_CHARS)),
	};
	let size = byteSize(capped);

	// Oldest log lines first. A dropped line frees its quoted text and one comma.
	if (size > MAX_RUN_BYTES && capped.log?.length) {
		let overflow = size - MAX_RUN_BYTES;
		let drop = 0;
		while (overflow > 0 && drop < capped.log.length) {
			overflow -= Buffer.byteLength(JSON.stringify(capped.log[drop])) + 1;
			drop += 1;
		}
		capped.log = capped.log.slice(drop);
		size = byteSize(capped);
	}

	const trimField = (read: () => string | undefined, write: (text: string | undefined) => void) => {
		for (let text = read(); size > MAX_RUN_BYTES && text; text = read()) {
			const next = cutText(text, size - MAX_RUN_BYTES);
			write(next || undefined);
			size = byteSize(capped);
		}
	};
	const field = (key: "explanation" | "partialDiff" | "diff" | "fixSummary" | "error") =>
		trimField(
			() => capped[key],
			(text) => {
				capped[key] = text;
			}
		);
	field("explanation");
	field("partialDiff");
	field("diff");
	// Free text that is normally small, trimmed last so it only matters for a run that is still too big.
	field("fixSummary");
	field("error");
	// A stored run written before steps existed may not have the field.
	capped.steps = capped.steps?.map((step) => ({ ...step }));
	for (const step of capped.steps ?? []) {
		trimField(
			() => step.detail,
			(text) => {
				step.detail = text;
			}
		);
	}
	return capped;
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
