/**
 * Read the forge schema from the CLI: its flags from `forge --help`, and the
 * policy ids it accepts from the error forge prints without `--policy`.
 */

import {
	BLOCKED_FORGE_FLAGS,
	parseTrustablScanHelp,
	POLICY_ID,
	type ScannerForgeSchema,
} from "../cli-schema";

const ACCEPTED_POLICIES = /accepted (?:values|categories):\s*\[([^\]]*)\]/i;

/** Read the policy ids from forge's "accepted categories: [a b c]" error text. */
export function parseForgeAcceptedPolicies(text: string): string[] {
	const match = String(text || "").match(ACCEPTED_POLICIES);
	if (!match) return [];
	return match[1]
		.split(/[\s,]+/)
		.map((item) => item.trim())
		.filter((item) => POLICY_ID.test(item));
}

export function forgeCliSchemaFromHelp(
	help: string,
	policies: string[],
	version?: string
): ScannerForgeSchema {
	return {
		version,
		flags: parseTrustablScanHelp(help).filter((item) => !BLOCKED_FORGE_FLAGS.has(item.flag)),
		policies,
	};
}
