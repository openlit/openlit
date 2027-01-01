/**
 * Build the forge argv and its display preview. Flags pass only when the forge
 * schema allows them, the same check the run params went through.
 */

import { flagFromKey, type ScannerForgeSchema } from "../cli-schema";
import { forgeSchemaAllowsFlag } from "../forge-params";
import type { ScannerForgeParams } from "../types";

function pushFlag(
	argv: string[],
	flag: string,
	value: string | boolean | undefined,
	schema?: ScannerForgeSchema
) {
	if (value === undefined || value === false || value === "") return;
	if (!forgeSchemaAllowsFlag(schema, flag)) return;
	if (value === true) {
		argv.push(`--${flag}`);
		return;
	}
	argv.push(`--${flag}`, String(value));
}

export function buildScannerForgeArgv(
	params: ScannerForgeParams,
	schema?: ScannerForgeSchema
): string[] {
	const argv = ["forge", "--policy", params.policies.join(",")];
	pushFlag(argv, "rules-ref", params.rulesRef, schema);
	for (const [key, value] of Object.entries(params.extras || {})) {
		const flag = flagFromKey(key);
		if (flag === "rules-ref") continue;
		pushFlag(argv, flag, value, schema);
	}
	return argv;
}

export function forgeCommandPreview(argv: string[]): string {
	return ["trustabl", ...argv].join(" ");
}
