import { join } from "node:path";

/**
 * CLI env vars passed through from the server, because network access depends
 * on them. The last group only exists on Windows, where the binary needs them
 * to start, find its profile and write temp files.
 */
const PASSTHROUGH_ENV = [
	"PATH",
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"NO_PROXY",
	"https_proxy",
	"http_proxy",
	"no_proxy",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"SYSTEMROOT",
	"USERPROFILE",
	"TEMP",
	"TMP",
	"APPDATA",
	"LOCALAPPDATA",
];

/**
 * Env for a Trustabl CLI process: an allowlist, never the server env, so
 * secrets such as NEXTAUTH_SECRET or the database URL never reach the binary.
 * `extra` holds only the keys the command needs; empty values are dropped, and
 * it cannot replace the passed-through or fixed values set here.
 */
export function buildTrustablCliEnv(
	input: { home?: string; extra?: Record<string, string | undefined> } = {}
): NodeJS.ProcessEnv {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(input.extra ?? {})) {
		if (value) env[name] = value;
	}
	for (const name of PASSTHROUGH_ENV) {
		const value = process.env[name];
		if (value) env[name] = value;
		else delete env[name];
	}
	const home = input.home ?? process.env.HOME;
	if (home) env.HOME = home;
	else delete env.HOME;
	// On Windows the profile and app-data folders follow a given home too, so the
	// CLI never reads the server account's own config.
	if (input.home && env.USERPROFILE) env.USERPROFILE = input.home;
	if (input.home && env.APPDATA) env.APPDATA = join(input.home, "AppData", "Roaming");
	if (input.home && env.LOCALAPPDATA) env.LOCALAPPDATA = join(input.home, "AppData", "Local");
	env.NO_COLOR = "1";
	// The CLI accepts 0, disabled, 1, full, minimal; "off" falls back to the user's config file.
	env.TRUSTABL_TELEMETRY = "disabled";
	return env as NodeJS.ProcessEnv;
}
