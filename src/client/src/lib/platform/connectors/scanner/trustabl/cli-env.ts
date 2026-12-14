/** CLI env vars passed through from the server, because network access depends on them. */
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
];

/**
 * Env for a Trustabl CLI process: an allowlist, never the server env, so
 * secrets such as NEXTAUTH_SECRET or the database URL never reach the binary.
 * `extra` holds only the keys the command needs; empty values are dropped.
 */
export function buildTrustablCliEnv(
	input: { home?: string; extra?: Record<string, string | undefined> } = {}
): NodeJS.ProcessEnv {
	const env: Record<string, string> = {};
	for (const name of PASSTHROUGH_ENV) {
		const value = process.env[name];
		if (value) env[name] = value;
	}
	const home = input.home ?? process.env.HOME;
	if (home) env.HOME = home;
	env.NO_COLOR = "1";
	// The CLI accepts 0, disabled, 1, full, minimal; "off" falls back to the user's config file.
	env.TRUSTABL_TELEMETRY = "disabled";
	for (const [name, value] of Object.entries(input.extra ?? {})) {
		if (value) env[name] = value;
	}
	return env as NodeJS.ProcessEnv;
}
