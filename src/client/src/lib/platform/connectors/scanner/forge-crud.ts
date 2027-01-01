/**
 * Project-scoped forge runs for scanner connectors.
 *
 * Forge needs policy ids, not a checkout. The adapter picks them: the caller's
 * own, or ones it prefills from an earlier scan of the same repository.
 */

import { getScannerRuntime, parseScannerSettings } from "./crud";
import { cachedForgeCheck } from "./forge-check-cache";
import { resolveScannerForgeParams } from "./forge-params";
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
import { normalizeScannerTarget, scannerCloneTarget } from "./target";
import {
	UnsupportedScannerCapabilityError,
	type ScannerAdapter,
	type ScannerForgeCheck,
	type ScannerForgeRun,
	type ScannerForgeRunInput,
} from "./types";
import {
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_POLICIES_REQUIRED,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NO_CONTENT,
	SCANNER_FORGE_RUN_NOT_FOUND,
	SCANNER_FORGE_UNSUPPORTED,
} from "@/constants/messages/en";

type ForgeMethod = "forge" | "checkForge" | "forgeSchema" | "resolveForgePolicies";

/**
 * Forge needs the capability flag and the method. Checked before any metadata
 * write, so an unsupported scanner is refused without touching its row.
 */
function requireForgeMethod<K extends ForgeMethod>(
	adapter: ScannerAdapter,
	sourceType: string,
	method: K
): NonNullable<ScannerAdapter[K]> {
	const fn = adapter[method];
	if (adapter.capabilities().forge !== true || typeof fn !== "function") {
		throw new UnsupportedScannerCapabilityError(sourceType, "forge", SCANNER_FORGE_UNSUPPORTED);
	}
	return fn.bind(adapter) as NonNullable<ScannerAdapter[K]>;
}

export async function runScannerForge(id: string, input: ScannerForgeRunInput = {}) {
	const { adapter, connector, row } = await getScannerRuntime(id);
	const forge = requireForgeMethod(adapter, connector.type, "forge");
	const forgeSchema = requireForgeMethod(adapter, connector.type, "forgeSchema");
	const resolveForgePolicies = requireForgeMethod(adapter, connector.type, "resolveForgePolicies");

	const settings = parseScannerSettings(row.settings);
	const target = scannerCloneTarget(normalizeScannerTarget(input.target || settings.target));
	// Extras are checked against the installed CLI's flags before anything is saved.
	const schema = input.extras && Object.keys(input.extras).length ? await forgeSchema() : undefined;
	const params = resolveScannerForgeParams(input, schema);
	const { policies, source: policySource } = await resolveForgePolicies({
		jobs: jobsFromMetadata(row.metadata || "{}"),
		target,
		policies: params.policies,
		sourceJobId: input.sourceJobId,
	});
	if (!policies.length) throw new Error(SCANNER_FORGE_POLICIES_REQUIRED);
	params.policies = policies;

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
		result = await forge({ ...params, target, policySource });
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
	const { adapter, connector, row } = await getScannerRuntime(id);
	const run = forgeRunsFromMetadata(row.metadata || "{}").find((item) => item.id === runId);
	if (!run) throw new Error(SCANNER_FORGE_RUN_NOT_FOUND);
	return { adapter, connector, row, run };
}

export async function getScannerForgeRun(id: string, runId: string): Promise<ScannerForgeRun> {
	return (await findScannerForgeRun(id, runId)).run;
}

export async function checkScannerForgeRun(id: string, runId: string): Promise<ScannerForgeCheck> {
	const { adapter, connector, row, run } = await findScannerForgeRun(id, runId);
	const checkForge = requireForgeMethod(adapter, connector.type, "checkForge");
	const content = run.content;
	if (!content) throw new Error(SCANNER_FORGE_RUN_NO_CONTENT);
	// Keyed by the row the scoped lookup returned, so a hit never crosses environments.
	// A hit runs nothing: no runtime probe and no process.
	const key = `${row.id}|${runId}|${run.rulesRef ?? ""}`;
	return cachedForgeCheck(key, () => checkForge(content, run.rulesRef));
}
