/**
 * Project-scoped Trustabl Forge runs for scanner connectors.
 *
 * Forge needs policy ids, not a checkout. When the caller sends none, the
 * policies come from the latest Analyzer scan of the same repository.
 */

import { getScannerRuntime, parseScannerSettings } from "./crud";
import { resolveScannerForgeParams } from "./forge-params";
import {
	FALLBACK_FORGE_POLICIES,
	forgePoliciesFromJob,
	isAnalyzerJobForRepo,
	latestAnalyzerJobForRepo,
} from "./forge-policies";
import {
	forgeRunsFromMetadata,
	isScannerForgeRunId,
	newScannerForgeRunId,
	prependScannerForgeRun,
	reserveScannerForgeRun,
	ScannerForgeRunError,
	summarizeForgeRun,
} from "./forge-runs";
import { jobsFromMetadata } from "./jobs";
import { probeTrustablRuntime } from "./runtime";
import { normalizeScannerTarget, scannerCloneTarget } from "./target";
import type {
	ScannerForgeCheck,
	ScannerForgePolicySource,
	ScannerForgeRun,
	ScannerForgeRunInput,
} from "./types";
import {
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_POLICIES_REQUIRED,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NO_CONTENT,
	SCANNER_FORGE_RUN_NOT_FOUND,
	SCANNER_FORGE_UNSUPPORTED,
} from "@/constants/messages/en";

async function acceptedForgePolicies(): Promise<string[]> {
	try {
		const runtime = await probeTrustablRuntime();
		return runtime.forge?.policies.length ? runtime.forge.policies : FALLBACK_FORGE_POLICIES;
	} catch {
		return FALLBACK_FORGE_POLICIES;
	}
}

export async function runScannerForge(id: string, input: ScannerForgeRunInput = {}) {
	const { adapter, connector, row } = await getScannerRuntime(id);
	if (!adapter.forge) throw new Error(SCANNER_FORGE_UNSUPPORTED);

	const settings = parseScannerSettings(row.settings);
	const target = scannerCloneTarget(normalizeScannerTarget(input.target || settings.target));
	const params = resolveScannerForgeParams(input);
	const jobs = jobsFromMetadata(row.metadata || "{}");
	let policySource: ScannerForgePolicySource = { kind: "manual" };
	if (params.policies.length) {
		const source = input.sourceJobId
			? jobs.find((job) => job.id === input.sourceJobId && isAnalyzerJobForRepo(job, target))
			: undefined;
		if (source) policySource = { kind: "analyzer", jobId: source.id, scannedAt: source.startedAt };
	} else {
		const latest = latestAnalyzerJobForRepo(jobs, target);
		params.policies = forgePoliciesFromJob(latest, await acceptedForgePolicies());
		if (latest && params.policies.length) {
			policySource = { kind: "analyzer", jobId: latest.id, scannedAt: latest.startedAt };
		}
	}
	if (!params.policies.length) throw new Error(SCANNER_FORGE_POLICIES_REQUIRED);

	const running: ScannerForgeRun = {
		id: newScannerForgeRunId(),
		status: "running",
		target,
		...params,
		policySource,
		startedAt: new Date().toISOString(),
	};
	await reserveScannerForgeRun(row.id, running);
	let result: ScannerForgeRun;
	try {
		result = await adapter.forge({ ...params, target, policySource });
	} catch (error) {
		const message = error instanceof Error ? error.message : SCANNER_FORGE_FAILED;
		const failed: ScannerForgeRun = {
			...running,
			status: "failed",
			finishedAt: new Date().toISOString(),
			error: message,
		};
		await prependScannerForgeRun(row.id, failed);
		throw new ScannerForgeRunError(message, summarizeForgeRun(failed));
	}
	// A failed save is not a failed forge; the running entry reads as failed once abandoned.
	const run: ScannerForgeRun = { ...result, id: running.id };
	await prependScannerForgeRun(row.id, run);
	return { connector, run: summarizeForgeRun(run) };
}

// Scoped to the request environment as well as the project, like runScannerForge.
async function findScannerForgeRun(id: string, runId: string) {
	if (!isScannerForgeRunId(runId)) throw new Error(SCANNER_FORGE_RUN_ID_INVALID);
	const { adapter, row } = await getScannerRuntime(id);
	const run = forgeRunsFromMetadata(row.metadata || "{}").find((item) => item.id === runId);
	if (!run) throw new Error(SCANNER_FORGE_RUN_NOT_FOUND);
	return { adapter, run };
}

export async function getScannerForgeRun(id: string, runId: string): Promise<ScannerForgeRun> {
	return (await findScannerForgeRun(id, runId)).run;
}

export async function checkScannerForgeRun(id: string, runId: string): Promise<ScannerForgeCheck> {
	const { adapter, run } = await findScannerForgeRun(id, runId);
	if (!run.content) throw new Error(SCANNER_FORGE_RUN_NO_CONTENT);
	if (!adapter.checkForge) throw new Error(SCANNER_FORGE_UNSUPPORTED);
	return adapter.checkForge(run.content, run.rulesRef);
}
