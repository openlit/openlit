"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import getMessage from "@/constants/messages";
import { getRequestHeaders } from "@/utils/api";
import type {
	ScannerEnrichParams,
	ScannerEnrichRun,
} from "@/lib/platform/connectors/scanner/types";

const POLL_INTERVAL_MS = 1000;
export const MAX_POLL_INTERVAL_MS = 15_000;
const NOT_FOUND = 404;
/** Consecutive failed loads of the latest run before the UI reports the failure. */
const LOAD_FAILURES_BEFORE_ERROR = 3;

/** An error the server answered with; network failures carry no status. */
class EnrichRequestError extends Error {
	constructor(
		message: string,
		readonly status: number
	) {
		super(message);
	}
}

/**
 * Only a 404 means the run is gone. Anything else (a locked database, an
 * expired session, a dropped connection) can clear up while the run keeps going.
 */
function isRunGone(error: unknown): boolean {
	return error instanceof EnrichRequestError && error.status === NOT_FOUND;
}

/** Wait after the n-th consecutive failed check: 1s before the first, then 2s, 4s, 8s, up to 15s. */
function pollDelay(failures: number): number {
	return Math.min(POLL_INTERVAL_MS * 2 ** failures, MAX_POLL_INTERVAL_MS);
}

async function requestJson<T>(url: string, fallback: string, init: RequestInit = {}): Promise<T> {
	const response = await fetch(url, {
		...init,
		headers: getRequestHeaders(init.body ? { "Content-Type": "application/json" } : undefined),
	});
	const body = await response.json().catch(() => null);
	if (!response.ok) {
		throw new EnrichRequestError(
			typeof body === "string" ? body : body?.err || fallback,
			response.status
		);
	}
	return body as T;
}

/**
 * The latest Enrich run for one finding: loads it, polls while it runs, and
 * starts, cancels, retries or discards it through the scanner enrich API.
 */
export function useScannerEnrich({
	connectorId,
	jobId,
	alertNumber,
}: {
	connectorId?: string;
	jobId?: string;
	alertNumber?: number;
}) {
	const messages = getMessage();
	const [run, setRun] = useState<ScannerEnrichRun | null>(null);
	const [busy, setBusy] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [loadFailed, setLoadFailed] = useState(false);
	// Consecutive failed progress checks for one run; a different run starts from zero.
	const pollFailures = useRef({ runId: "", count: 0 });
	const [pollRetry, setPollRetry] = useState(0);
	const base = connectorId ? `/api/scanners/${encodeURIComponent(connectorId)}/enrich` : "";
	// Action responses apply only while the finding they were sent for is still selected.
	const selection = `${base}|${jobId}|${alertNumber}`;
	const selectionRef = useRef(selection);
	selectionRef.current = selection;

	// Load the latest run, retrying with backoff until it arrives so Enrich is never offered
	// while a run for this finding might still be in progress.
	useEffect(() => {
		setRun(null);
		setLoaded(false);
		setLoadFailed(false);
		pollFailures.current = { runId: "", count: 0 };
		if (!base || !jobId || !alertNumber) return;
		let active = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let failures = 0;
		const params = new URLSearchParams({ jobId, alertNumber: String(alertNumber) });
		const load = () => {
			requestJson<{ run: ScannerEnrichRun | null }>(`${base}?${params}`, messages.SCANNER_ENRICH_LOAD_FAILED)
				.then((body) => {
					if (!active) return;
					setRun(body.run);
					setLoaded(true);
					setLoadFailed(false);
				})
				.catch(() => {
					if (!active) return;
					failures += 1;
					if (failures >= LOAD_FAILURES_BEFORE_ERROR) setLoadFailed(true);
					timer = setTimeout(load, pollDelay(failures));
				});
		};
		load();
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [alertNumber, base, jobId, messages.SCANNER_ENRICH_LOAD_FAILED]);

	useEffect(() => {
		if (!base || run?.status !== "running") return;
		let active = true;
		const runId = run.id;
		const failures = pollFailures.current.runId === runId ? pollFailures.current.count : 0;
		const timer = setTimeout(() => {
			requestJson<{ run: ScannerEnrichRun }>(
				`${base}/${encodeURIComponent(runId)}`,
				messages.SCANNER_ENRICH_LOAD_FAILED
			)
				.then((body) => {
					if (!active) return;
					pollFailures.current = { runId, count: 0 };
					setRun(body.run);
				})
				.catch((error: unknown) => {
					if (!active) return;
					if (!isRunGone(error)) {
						pollFailures.current = { runId, count: failures + 1 };
						setPollRetry((count) => count + 1);
						return;
					}
					toast.error(error instanceof Error ? error.message : messages.SCANNER_ENRICH_LOAD_FAILED);
					setRun(null);
				});
		}, pollDelay(failures));
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [base, messages.SCANNER_ENRICH_LOAD_FAILED, pollRetry, run]);

	const perform = useCallback(
		async (action: () => Promise<void>) => {
			setBusy(true);
			try {
				await action();
			} catch (error) {
				toast.error(error instanceof Error ? error.message : messages.SCANNER_ENRICH_FAILED);
			} finally {
				setBusy(false);
			}
		},
		[messages.SCANNER_ENRICH_FAILED]
	);

	const start = useCallback(
		(params: ScannerEnrichParams) =>
			perform(async () => {
				if (!base || !jobId || !alertNumber) return;
				const sentFor = selectionRef.current;
				const body = await requestJson<{ run: ScannerEnrichRun }>(base, messages.SCANNER_ENRICH_FAILED, {
					method: "POST",
					body: JSON.stringify({ jobId, alertNumber, ...params }),
				});
				if (selectionRef.current === sentFor) setRun(body.run);
			}),
		[alertNumber, base, jobId, messages.SCANNER_ENRICH_FAILED, perform]
	);

	const cancel = useCallback(
		() =>
			perform(async () => {
				if (!base || !run) return;
				const sentFor = selectionRef.current;
				try {
					const body = await requestJson<{ run: ScannerEnrichRun }>(
						`${base}/${encodeURIComponent(run.id)}/cancel`,
						messages.SCANNER_ENRICH_FAILED,
						{ method: "POST" }
					);
					if (selectionRef.current === sentFor) setRun(body.run);
				} catch (error) {
					// The run is gone: drop it now so the next progress check doesn't report it a second time.
					if (isRunGone(error) && selectionRef.current === sentFor) setRun(null);
					throw error;
				}
			}),
		[base, messages.SCANNER_ENRICH_FAILED, perform, run]
	);

	const discard = useCallback(
		() =>
			perform(async () => {
				if (!base || !run) return;
				const sentFor = selectionRef.current;
				try {
					await requestJson(`${base}/${encodeURIComponent(run.id)}`, messages.SCANNER_ENRICH_FAILED, {
						method: "DELETE",
					});
				} catch (error) {
					// Already gone is the state discard wanted: clear it without an error.
					if (!isRunGone(error)) throw error;
				}
				if (selectionRef.current === sentFor) setRun(null);
			}),
		[base, messages.SCANNER_ENRICH_FAILED, perform, run]
	);

	const retry = useCallback(() => {
		if (!run) return Promise.resolve();
		return start({
			provider: run.provider,
			model: run.model,
			attempts: run.attempts,
			recheck: run.recheck,
			baseRef: run.baseRef,
		});
	}, [run, start]);

	return { run, busy, loaded, loadFailed, start, cancel, discard, retry };
}
