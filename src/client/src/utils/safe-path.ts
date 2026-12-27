/**
 * Validate a caller-supplied value that will be used for client-side
 * navigation (`router.push`, `window.location`, a breadcrumb `href`).
 *
 * Only same-origin, path-relative targets are allowed. Absolute URLs,
 * protocol-relative (`//host`), backslash tricks (`/\\host`) and — most
 * importantly — `javascript:` / `data:` pseudo-URLs are rejected and replaced
 * with `fallback`. Without this, a `?from=javascript:...` style parameter fed
 * to `router.push()` executes script in the app origin (stored/reflected XSS).
 *
 * Mirrors the login `callbackUrl` check; shared so every `from`/redirect sink
 * uses the same rule.
 */
export function safeInternalPath(value: string | null | undefined, fallback: string): string {
	if (!value) return fallback;
	// Reject absolute URLs, protocol-relative (`//host`) and backslash tricks.
	// The single-leading-slash requirement also rejects `javascript:`/`data:`
	// (they do not start with `/`).
	if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) {
		return fallback;
	}
	if (typeof window === "undefined") {
		// SSR / tests: the string checks above are sufficient to keep this a
		// path-relative, same-origin reference.
		return value;
	}
	try {
		// Resolve against the current origin and confirm it stays same-origin.
		const resolved = new URL(value, window.location.origin);
		if (resolved.origin !== window.location.origin) return fallback;
		return `${resolved.pathname}${resolved.search}${resolved.hash}`;
	} catch {
		return fallback;
	}
}
