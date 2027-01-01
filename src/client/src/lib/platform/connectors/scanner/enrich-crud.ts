/**
 * Project-scoped Enrich runs for scanner connectors.
 *
 * A run is validated, given its Vault key and connector token inside the
 * request (session and database config come from the request), recorded as
 * running, and then executed in the background by the connector's adapter.
 * Progress lands in connector metadata, which the UI polls. Keys and tokens
 * are only ever held in memory for the duration of the run.
 *
 * The stored run is shared between server processes: the owner checks it
 * while running and stops when another process cancelled or removed it.
 */

import { randomUUID } from "crypto";
import {
	SCANNER_ENRICH_CANCELLED,
	SCANNER_ENRICH_FAILED,
	SCANNER_ENRICH_FINDING_NOT_FOUND,
	SCANNER_ENRICH_NO_LOCATION,
	SCANNER_ENRICH_PROVIDER_NOT_OFFERED,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_ENRICH_RUNNING,
	SCANNER_ENRICH_SECRET_UNSUPPORTED,
	SCANNER_ENRICH_TIMED_OUT,
	SCANNER_JOB_NOT_FOUND,
	SCANNER_RUNTIME_NOT_INSTALLED,
} from "@/constants/messages/en";
import { resolveSourceSecret } from "../datasource/http/secret";
import { getScannerConnector, getScannerRuntime } from "./crud";
import { ENRICH_RUN_TIMEOUT_MS, scannerFindingKey } from "./enrich-params";
import { listScannerEnrichProviders, resolveScannerEnrichProviderKey } from "./enrich-providers";
import {
	enrichRunsFromMetadata,
	readScannerEnrichRun,
	removeScannerEnrichRun,
	reserveScannerEnrichRun,
	settleStaleEnrichRun,
	updateScannerEnrichRun,
} from "./enrich-runs";
import { jobsFromMetadata } from "./jobs";
import {
	UnsupportedScannerCapabilityError,
	type ScannerAdapter,
	type ScannerEnrichInput,
	type ScannerEnrichProviderSpec,
	type ScannerEnrichRun,
	type ScannerFinding,
	type ScannerJob,
} from "./types";

/** How often a run's owner checks whether another process stopped the run. */
export const ENRICH_STOP_POLL_MS = 2_000;

const activeRuns = new Map<string, AbortController>();
/** Connectors whose start is past the one-run check but not yet registered. */
const startingConnectors = new Set<string>();

export function __resetScannerEnrichRegistryForTests(): void {
	for (const controller of Array.from(activeRuns.values())) controller.abort();
	activeRuns.clear();
	startingConnectors.clear();
}

function settle(run: ScannerEnrichRun): ScannerEnrichRun {
	return settleStaleEnrichRun(run, activeRuns.has(run.id));
}

async function findRun(id: string, runId: string) {
	const row = await getScannerConnector(id);
	const run = enrichRunsFromMetadata(row.metadata || "{}").find((item) => item.id === runId);
	if (!run) throw new Error(SCANNER_ENRICH_RUN_NOT_FOUND);
	return { row, run };
}

export async function listScannerEnrichProvidersFor(id: string) {
	const { adapter } = await getScannerRuntime(id);
	if (adapter.capabilities().enrich !== true) return [];
	return listScannerEnrichProviders(adapter.enrichProviders?.() ?? []);
}

export async function startScannerEnrich(
	id: string,
	input: ScannerEnrichInput
): Promise<ScannerEnrichRun> {
	const { adapter, row } = await getScannerRuntime(id);
	const runEnrich = adapter.enrich?.bind(adapter);
	if (adapter.capabilities().enrich !== true || !runEnrich) {
		throw new UnsupportedScannerCapabilityError(row.type, "enrich");
	}
	// Without a way to tell secret findings apart, any finding could leak a secret to the provider.
	const isSecretFinding = adapter.isSecretFinding?.bind(adapter);
	if (!isSecretFinding) throw new UnsupportedScannerCapabilityError(row.type, "enrich");
	const job = jobsFromMetadata(row.metadata || "{}").find((item) => item.id === input.jobId);
	if (!job) throw new Error(SCANNER_JOB_NOT_FOUND);
	const finding = job.findings?.[input.alertNumber - 1];
	if (!finding) throw new Error(SCANNER_ENRICH_FINDING_NOT_FOUND);
	if (!finding.path || !finding.line) throw new Error(SCANNER_ENRICH_NO_LOCATION);
	if (isSecretFinding(finding)) throw new Error(SCANNER_ENRICH_SECRET_UNSUPPORTED);
	const providers = adapter.enrichProviders?.() ?? [];
	if (!providers.some((item) => item.id === input.provider)) {
		throw new Error(SCANNER_ENRICH_PROVIDER_NOT_OFFERED);
	}
	if (
		startingConnectors.has(row.id) ||
		enrichRunsFromMetadata(row.metadata || "{}").some((run) => activeRuns.has(run.id))
	) {
		throw new Error(SCANNER_ENRICH_RUNNING);
	}
	// Reserve the connector before the first await so a concurrent start is refused.
	startingConnectors.add(row.id);
	try {
		return await launchScannerEnrich(row, adapter, runEnrich, providers, job, finding, input);
	} finally {
		startingConnectors.delete(row.id);
	}
}

async function launchScannerEnrich(
	row: Awaited<ReturnType<typeof getScannerRuntime>>["row"],
	adapter: ScannerAdapter,
	runEnrich: NonNullable<ScannerAdapter["enrich"]>,
	providers: ScannerEnrichProviderSpec[],
	job: ScannerJob,
	finding: ScannerFinding,
	input: ScannerEnrichInput
): Promise<ScannerEnrichRun> {
	if (adapter.isRuntimeInstalled && !(await adapter.isRuntimeInstalled())) {
		throw new Error(SCANNER_RUNTIME_NOT_INSTALLED);
	}

	const providerKey = await resolveScannerEnrichProviderKey(providers, input.provider);
	const secret = await resolveSourceSecret(row.secretRef, undefined, row.projectId, {
		clickHouseVault: false,
	});
	const githubToken = secret.credentials.githubToken || secret.credentials.token || undefined;

	// The re-check runs with the scan's own options, except verbose output (it would mix into the JSON it
	// parses) and --no-rules-update (the re-check runs with an empty HOME, so there are no cached rules).
	const { detectors: _detectors, verbose: _verbose, noRulesUpdate: _noRulesUpdate, ...scanParams } = job.params || {};
	// Without an explicit ref, Enrich works on the ref the scan recorded.
	const baseRef = input.baseRef || job.ref;
	let run: ScannerEnrichRun = {
		id: `enrich:${randomUUID()}`,
		status: "running",
		jobId: job.id,
		alertNumber: input.alertNumber,
		findingKey: scannerFindingKey(finding),
		ruleId: finding.ruleId,
		path: finding.path,
		line: finding.line,
		endLine: finding.endLine,
		target: job.target,
		baseRef,
		provider: input.provider,
		model: input.model,
		attempts: input.attempts,
		attempt: 0,
		recheck: input.recheck,
		steps: [
			{ key: "clone", status: "running" },
			{ key: "enrich", status: "pending" },
			{ key: "recheck", status: "pending" },
			{ key: "diff", status: "pending" },
		],
		startedAt: new Date().toISOString(),
	};
	const controller = new AbortController();
	activeRuns.set(run.id, controller);
	try {
		await reserveScannerEnrichRun(row.id, run);
	} catch (error) {
		activeRuns.delete(run.id);
		throw error;
	}
	const started = run;
	const timeout = setTimeout(
		() => controller.abort(Object.assign(new Error(SCANNER_ENRICH_TIMED_OUT), { name: "TimeoutError" })),
		ENRICH_RUN_TIMEOUT_MS
	);
	const stopWatch = setInterval(() => {
		readScannerEnrichRun(row.id, run.id)
			.then((stored) => {
				if (stored?.status !== "running") controller.abort();
			})
			.catch(() => undefined);
	}, ENRICH_STOP_POLL_MS);
	stopWatch.unref?.();
	controller.signal.addEventListener(
		"abort",
		() => {
			clearTimeout(timeout);
			clearInterval(stopWatch);
		},
		{ once: true }
	);

	void (async () => {
		try {
			const result = await runEnrich({
				runId: run.id,
				finding,
				alertNumber: input.alertNumber,
				target: job.target,
				params: {
					provider: input.provider,
					model: input.model,
					attempts: input.attempts,
					recheck: input.recheck,
					baseRef,
				},
				providerKey,
				githubToken,
				scanParams,
				signal: controller.signal,
				onProgress: async (patch) => {
					run = { ...run, ...patch, status: "running" };
					if (!(await updateScannerEnrichRun(row.id, run))) controller.abort();
				},
			});
			run = { ...run, ...result };
		} catch (error) {
			run = {
				...run,
				status: "failed",
				failure: "error",
				error: error instanceof Error ? error.message : SCANNER_ENRICH_FAILED,
				finishedAt: new Date().toISOString(),
			};
		} finally {
			clearTimeout(timeout);
			clearInterval(stopWatch);
			// Still claimed while the result is written, and never written over a cancel or discard.
			await updateScannerEnrichRun(row.id, run).catch(() => undefined);
			activeRuns.delete(run.id);
		}
	})();

	return started;
}

export async function getScannerEnrichRun(id: string, runId: string): Promise<ScannerEnrichRun> {
	const { run } = await findRun(id, runId);
	return settle(run);
}

export async function latestScannerEnrichRun(
	id: string,
	jobId: string,
	alertNumber: number
): Promise<ScannerEnrichRun | null> {
	const row = await getScannerConnector(id);
	const run = enrichRunsFromMetadata(row.metadata || "{}").find(
		(item) => item.jobId === jobId && item.alertNumber === alertNumber
	);
	return run ? settle(run) : null;
}

export async function cancelScannerEnrich(id: string, runId: string): Promise<ScannerEnrichRun> {
	const { row, run } = await findRun(id, runId);
	const controller = activeRuns.get(run.id);
	if (controller) {
		controller.abort();
		return run;
	}
	if (run.status !== "running") return settle(run);
	// Another process owns the run: it sees the stored cancel and stops.
	const cancelled: ScannerEnrichRun = {
		...run,
		status: "cancelled",
		error: SCANNER_ENRICH_CANCELLED,
		finishedAt: new Date().toISOString(),
	};
	if (await updateScannerEnrichRun(row.id, cancelled)) return cancelled;
	const current = await readScannerEnrichRun(row.id, run.id);
	if (!current) throw new Error(SCANNER_ENRICH_RUN_NOT_FOUND);
	return settle(current);
}

export async function discardScannerEnrich(id: string, runId: string): Promise<{ ok: true }> {
	const { row, run } = await findRun(id, runId);
	if (activeRuns.has(run.id)) throw new Error(SCANNER_ENRICH_RUNNING);
	await removeScannerEnrichRun(row.id, run.id);
	return { ok: true };
}
