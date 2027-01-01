import {
	SCANNER_ENRICH_ATTEMPTS_INVALID,
	SCANNER_ENRICH_FINDING_INVALID,
	SCANNER_ENRICH_MODEL_INVALID,
	SCANNER_ENRICH_PROVIDER_INVALID,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_JOB_ID_INVALID,
} from "@/constants/messages/en";
import { isScannerJobId } from "./job-findings";
import { normalizeScannerRef } from "./target";
import type { ScannerEnrichInput, ScannerEnrichProvider } from "./types";

export const SCANNER_ENRICH_RUN_ID_PATTERN = /^enrich:[A-Za-z0-9_-]+$/;
export const SCANNER_ENRICH_MAX_ATTEMPTS = 2;
export const ENRICH_RUN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Every provider id the Enrich contract knows. A request naming another is
 * malformed; whether a connector offers the provider is checked against its
 * adapter when the run starts.
 */
export const SCANNER_ENRICH_PROVIDER_IDS: readonly ScannerEnrichProvider[] = ["anthropic", "openai", "google"];

const PROVIDERS = new Set<ScannerEnrichProvider>(SCANNER_ENRICH_PROVIDER_IDS);
const MODEL = /^[A-Za-z0-9._:/-]{1,100}$/;
const MAX_ALERT_NUMBER = 10_000;

/**
 * Identifies a finding across scans by its rule, file, tool, and scope. The
 * line is left out because an edit above the finding moves it.
 */
export function scannerFindingKey(finding: {
	ruleId: string;
	path?: string;
	toolName?: string;
	scope?: string;
}): string {
	return [finding.ruleId, finding.path || "", finding.toolName || "", finding.scope || ""].join("|");
}

export function isScannerEnrichRunId(value: string): boolean {
	return SCANNER_ENRICH_RUN_ID_PATTERN.test(value);
}

/**
 * True when a run does not exist. Accepts the Error the Enrich CRUD throws and
 * the string `asaw` turns it into ("Error: <message>"), which routes receive.
 */
export function isScannerEnrichRunNotFound(err: unknown): boolean {
	const message = err instanceof Error ? err.message : err;
	return (
		message === SCANNER_ENRICH_RUN_NOT_FOUND ||
		message === `Error: ${SCANNER_ENRICH_RUN_NOT_FOUND}`
	);
}

export function isScannerEnrichAlertNumber(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isInteger(value) &&
		value >= 1 &&
		value <= MAX_ALERT_NUMBER
	);
}

export function parseScannerEnrichInput(body: Record<string, unknown>): ScannerEnrichInput {
	const jobId = String(body.jobId || "");
	if (!isScannerJobId(jobId)) throw new Error(SCANNER_JOB_ID_INVALID);
	if (!isScannerEnrichAlertNumber(body.alertNumber)) {
		throw new Error(SCANNER_ENRICH_FINDING_INVALID);
	}
	const provider = String(body.provider || "") as ScannerEnrichProvider;
	if (!PROVIDERS.has(provider)) throw new Error(SCANNER_ENRICH_PROVIDER_INVALID);
	const model = body.model == null ? "" : String(body.model).trim();
	if (model && !MODEL.test(model)) throw new Error(SCANNER_ENRICH_MODEL_INVALID);
	const attempts = body.attempts == null ? 1 : body.attempts;
	if (
		typeof attempts !== "number" ||
		!Number.isInteger(attempts) ||
		attempts < 1 ||
		attempts > SCANNER_ENRICH_MAX_ATTEMPTS
	) {
		throw new Error(SCANNER_ENRICH_ATTEMPTS_INVALID);
	}
	return {
		jobId,
		alertNumber: body.alertNumber,
		provider,
		model: model || undefined,
		attempts,
		recheck: body.recheck !== false,
		baseRef: normalizeScannerRef(body.baseRef),
	};
}
