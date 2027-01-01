import { buildTrustablCliEnv } from "./cli-env";

/** Env for forge commands and probes. XDG_CACHE_HOME is passed so the CLI shares its rules cache. */
export function trustablForgeEnv(): NodeJS.ProcessEnv {
	return buildTrustablCliEnv({ extra: { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME } });
}
