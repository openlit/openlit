/**
 * Forge probes for the runtime info: the flags from `forge --help` and the
 * policy ids the CLI accepts, cached per binary and version.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScannerForgeSchema } from "../cli-schema";
import { getScannerProcessRunner } from "../process";
import { trustablForgeEnv } from "./forge-env";
import { FALLBACK_FORGE_POLICIES } from "./forge-policies";
import { forgeCliSchemaFromHelp, parseForgeAcceptedPolicies } from "./forge-schema";

const HELP_TIMEOUT_MS = 15_000;
const forgeSchemaCache = new Map<string, ScannerForgeSchema>();

export function __resetForgeSchemaCacheForTests(): void {
	forgeSchemaCache.clear();
}

/**
 * Forge reads SDK manifests from its working directory. Give every run an
 * empty one so only the requested policies count and no host path is read.
 */
export async function withEmptyForgeDir<T>(run: (cwd: string) => Promise<T>): Promise<T> {
	const cwd = await mkdtemp(join(tmpdir(), "openlit-forge-"));
	try {
		return await run(cwd);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

/**
 * Forge lists the policy ids it accepts when it runs without `--policy` in a
 * directory with no SDK manifests. Run it in an empty temp directory so it
 * never inspects the OpenLIT server's working directory.
 */
async function describeForgePolicies(bin: string): Promise<string[]> {
	return withEmptyForgeDir(async (cwd) => {
		try {
			const result = await getScannerProcessRunner().run({
				bin,
				argv: ["forge"],
				env: trustablForgeEnv(),
				timeoutMs: HELP_TIMEOUT_MS,
				cwd,
			});
			return parseForgeAcceptedPolicies(`${result.stdout || ""}\n${result.stderr || ""}`);
		} catch {
			return [];
		}
	});
}

export async function describeForgeSchema(
	bin: string,
	version?: string | null
): Promise<ScannerForgeSchema | undefined> {
	const cacheKey = `forge::${bin}::${version || "unknown"}`;
	const cached = forgeSchemaCache.get(cacheKey);
	if (cached) return cached;
	try {
		const result = await getScannerProcessRunner().run({
			bin,
			argv: ["forge", "--help"],
			env: trustablForgeEnv(),
			timeoutMs: HELP_TIMEOUT_MS,
		});
		const help = `${result.stdout || ""}\n${result.stderr || ""}`;
		if (result.exitCode !== 0 || !/--policy\b/.test(help)) return undefined;
		const policies = await describeForgePolicies(bin);
		const schema = forgeCliSchemaFromHelp(
			help,
			policies.length ? policies : FALLBACK_FORGE_POLICIES,
			version || undefined
		);
		forgeSchemaCache.set(cacheKey, schema);
		return schema;
	} catch {
		return undefined;
	}
}
