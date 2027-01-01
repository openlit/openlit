/**
 * Resolve forge flags. Forge reads policies instead of cloning the repository,
 * and writes SKILL.md to stdout, so no output path is ever passed.
 */

import {
	BLOCKED_FORGE_FLAGS,
	flagFromKey,
	POLICY_ID,
	type ScannerForgeSchema,
} from "./cli-schema";
import { optionalString } from "./scan-params";
import { normalizeScannerRef } from "./target";
import type { ScannerForgeParams, ScannerForgeRunInput } from "./types";
import {
	SCANNER_FORGE_EXTRAS_INVALID,
	SCANNER_FORGE_FILE_NAME_INVALID,
	SCANNER_FORGE_POLICY_INVALID,
} from "@/constants/messages/en";

export const FORGE_DEFAULT_FILE_NAME = "SKILL.md";
const MAX_POLICIES = 32;
export const MAX_FORGE_EXTRAS = 20;
const FILE_NAME = /^[A-Za-z0-9._-]{1,100}\.md$/;
const EXTRA_KEY = /^[a-z][a-zA-Z0-9]{0,63}$/;
/** Flags OpenLIT can pass before the CLI schema is known. */
const FALLBACK_FORGE_FLAGS = new Set(["rules-ref"]);

export function normalizeForgePolicies(value: unknown): string[] {
	if (value == null || value === "") return [];
	const raw = Array.isArray(value) ? value : String(value).split(",");
	const policies: string[] = [];
	for (const item of raw) {
		const policy = String(item ?? "").trim().toLowerCase();
		if (!policy) continue;
		if (!POLICY_ID.test(policy)) throw new Error(SCANNER_FORGE_POLICY_INVALID);
		if (!policies.includes(policy)) policies.push(policy);
	}
	if (policies.length > MAX_POLICIES) throw new Error(SCANNER_FORGE_POLICY_INVALID);
	return policies;
}

export function normalizeForgeFileName(value: unknown): string {
	const name = String(value ?? "").trim();
	if (!name) return FORGE_DEFAULT_FILE_NAME;
	if (!FILE_NAME.test(name) || name.startsWith(".")) {
		throw new Error(SCANNER_FORGE_FILE_NAME_INVALID);
	}
	return name;
}

/**
 * Keep only extras that name a flag the CLI accepts. Unknown, blocked, or
 * malformed keys reject the whole input so they never reach connector metadata.
 * `allows` is the flag allowlist; without a CLI schema only OpenLIT-owned flags
 * are refused here and the full check runs when the run is resolved.
 */
function parseExtras(
	value: unknown,
	allows: (flag: string) => boolean
): Record<string, string | boolean> | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(SCANNER_FORGE_EXTRAS_INVALID);
	}
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length > MAX_FORGE_EXTRAS) throw new Error(SCANNER_FORGE_EXTRAS_INVALID);
	const extras: Record<string, string | boolean> = {};
	for (const [key, raw] of entries) {
		if (!EXTRA_KEY.test(key) || !allows(flagFromKey(key))) {
			throw new Error(SCANNER_FORGE_EXTRAS_INVALID);
		}
		if (typeof raw === "boolean") {
			extras[key] = raw;
			continue;
		}
		const text = optionalString(raw);
		if (!text || /[\r\n\0]/.test(text) || text.startsWith("-")) continue;
		extras[key] = text;
	}
	return Object.keys(extras).length ? extras : undefined;
}

/** Shape a request body. Values are validated again when the run is resolved. */
export function parseScannerForgeInput(body: Record<string, unknown>): ScannerForgeRunInput {
	const input: ScannerForgeRunInput = {};
	const target = optionalString(body.target);
	if (target) input.target = target;
	if (body.policies !== undefined && body.policies !== null && body.policies !== "") {
		input.policies = normalizeForgePolicies(body.policies);
	}
	const rulesRef = optionalString(body.rulesRef);
	if (rulesRef) input.rulesRef = rulesRef;
	const fileName = optionalString(body.fileName);
	if (fileName) input.fileName = fileName;
	const sourceJobId = optionalString(body.sourceJobId);
	if (sourceJobId) input.sourceJobId = sourceJobId;
	const extras = parseExtras(body.extras, (flag) => !BLOCKED_FORGE_FLAGS.has(flag));
	if (extras) input.extras = extras;
	return input;
}

/**
 * Validate run params; throws with a user-facing message. Extras must name a
 * flag from the CLI schema, or a known fallback flag when no schema is cached.
 */
export function resolveScannerForgeParams(
	input: ScannerForgeRunInput,
	schema?: ScannerForgeSchema
): ScannerForgeParams {
	return {
		policies: normalizeForgePolicies(input.policies),
		rulesRef: normalizeScannerRef(input.rulesRef),
		fileName: normalizeForgeFileName(input.fileName),
		extras: parseExtras(input.extras, (flag) => forgeSchemaAllowsFlag(schema, flag)),
	};
}

/** Whether a forge flag may reach the CLI: never a blocked flag, and only schema or fallback flags. */
export function forgeSchemaAllowsFlag(schema: ScannerForgeSchema | undefined, flag: string): boolean {
	if (BLOCKED_FORGE_FLAGS.has(flag)) return false;
	if (!schema?.flags.length) return FALLBACK_FORGE_FLAGS.has(flag);
	return schema.flags.some((item) => item.flag === flag);
}
