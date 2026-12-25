/**
 * HTTP error shape for the Forge routes: always `{ err }`, plus `run` when a
 * failed run was recorded. Kept local to Forge; the shared errorResponse
 * helper still answers other callers with a bare string.
 */

import { sanitizeErrorMessage } from "@/utils/validation";
import { UnsupportedScannerCapabilityError, type ScannerForgeRun } from "./types";
import {
	SCANNER_CONNECTOR_NO_PROJECT,
	SCANNER_CONNECTOR_NOT_FOUND,
	SCANNER_FORGE_CHECK_BUSY,
	SCANNER_FORGE_EXTRAS_INVALID,
	SCANNER_FORGE_FILE_NAME_INVALID,
	SCANNER_FORGE_POLICIES_REQUIRED,
	SCANNER_FORGE_POLICY_INVALID,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NO_CONTENT,
	SCANNER_FORGE_RUN_NOT_FOUND,
	SCANNER_FORGE_RUNNING,
	SCANNER_FORGE_UNSUPPORTED,
	SCANNER_METADATA_CONFLICT,
	SCANNER_REF_INVALID,
	SCANNER_TARGET_INVALID,
	SCANNER_TARGET_REQUIRED,
	SCANNER_UNAUTHORIZED,
} from "@/constants/messages/en";

const NOT_FOUND = new Set([SCANNER_CONNECTOR_NOT_FOUND, SCANNER_FORGE_RUN_NOT_FOUND]);
const CONFLICT = new Set([SCANNER_FORGE_RUNNING, SCANNER_METADATA_CONFLICT]);
const TOO_MANY_REQUESTS = new Set([SCANNER_FORGE_CHECK_BUSY]);
const BAD_REQUEST = new Set([
	SCANNER_CONNECTOR_NO_PROJECT,
	SCANNER_FORGE_EXTRAS_INVALID,
	SCANNER_FORGE_FILE_NAME_INVALID,
	SCANNER_FORGE_POLICIES_REQUIRED,
	SCANNER_FORGE_POLICY_INVALID,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NO_CONTENT,
	SCANNER_FORGE_UNSUPPORTED,
	SCANNER_REF_INVALID,
	SCANNER_TARGET_INVALID,
	SCANNER_TARGET_REQUIRED,
]);

/** Status for a message the crud layer throws; anything unrecognised is a server error. */
export function forgeErrorStatus(message: string): number {
	if (NOT_FOUND.has(message)) return 404;
	if (CONFLICT.has(message)) return 409;
	if (TOO_MANY_REQUESTS.has(message)) return 429;
	if (BAD_REQUEST.has(message)) return 400;
	return 500;
}

export function forgeJsonError(err: string, status: number, run?: ScannerForgeRun): Response {
	return Response.json(run ? { err, run } : { err }, { status });
}

export function forgeUnauthorized(): Response {
	return forgeJsonError(SCANNER_UNAUTHORIZED, 401);
}

// A literal, not the class `.name`: minification can mangle that, while the instance sets its own name.
const UNSUPPORTED_PREFIX = "UnsupportedScannerCapabilityError:";

/**
 * The typed unsupported error, as thrown or as `asaw` hands it back
 * ("UnsupportedScannerCapabilityError: <message>").
 */
function isUnsupportedCapability(error: unknown): boolean {
	if (error instanceof UnsupportedScannerCapabilityError) return true;
	return typeof error === "string" && error.startsWith(UNSUPPORTED_PREFIX);
}

/**
 * Maps a thrown error to `{ err }` and a status. A known message is shown as
 * is. An unknown one answers 500 with the fallback, so internals stay private.
 * An unsupported capability always answers the Forge-specific message, never
 * the adapter's own text.
 */
export function forgeErrorResponse(error: unknown, fallback: string): Response {
	if (isUnsupportedCapability(error)) return forgeJsonError(SCANNER_FORGE_UNSUPPORTED, 400);
	const message = sanitizeErrorMessage(error, fallback);
	const status = forgeErrorStatus(message);
	return forgeJsonError(status === 500 ? fallback : message, status);
}
