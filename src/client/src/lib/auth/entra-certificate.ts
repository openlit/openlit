import crypto, { type KeyObject } from "crypto";
import { constants as fsConstants, promises as fs } from "fs";
import type { FileHandle } from "fs/promises";
import type { TokenEndpointHandler } from "next-auth/providers/oauth";
import getMessage from "@/constants/messages";

/**
 * Microsoft Entra ID certificate credentials (private_key_jwt).
 *
 * Entra wants the certificate thumbprint in the client assertion header
 * (`x5t#S256`, or the older SHA-1 `x5t`). openid-client only sets `kid`, so
 * OpenLIT signs the assertion itself and hands it to openid-client as part of
 * the token request body; openid-client still validates the returned ID token.
 *
 * See https://learn.microsoft.com/en-us/entra/identity-platform/certificate-credentials
 */

/** Longest single PEM block accepted. */
const MAX_PEM_LENGTH = 16384;
/** Longest raw input (file or value) accepted; room for a chain or bag attributes. */
export const MAX_PEM_INPUT_LENGTH = 65536;
const ASSERTION_LIFETIME_SECONDS = 300;
export const CLIENT_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

export type EntraCertificateError =
	| "invalid_certificate"
	| "invalid_private_key"
	| "unsupported_key"
	| "key_mismatch";

export type EntraCertificateCredentials = {
	privateKey: KeyObject;
	/** base64url SHA-1 thumbprint of the DER certificate. */
	x5t: string;
	/** base64url SHA-256 thumbprint of the DER certificate. */
	x5tS256: string;
	/** Certificate expiry, for operator diagnostics. */
	validTo: Date;
};

function base64url(input: Buffer | string) {
	return Buffer.from(input).toString("base64url");
}

/**
 * Accept PEM pasted with real newlines or with literal `\n` escapes (common in
 * `.env` files and container environments). Returns the first PEM block whose
 * label matches, ignoring surrounding text such as openssl "Bag Attributes"
 * and further blocks such as the rest of a certificate chain.
 */
function extractPemBlock(raw: string, labels: RegExp): string | null {
	if (typeof raw !== "string") return null;
	const value = raw.replace(/\\r\\n|\\n/g, "\n").replace(/\r\n/g, "\n").trim();
	if (!value || value.length > MAX_PEM_INPUT_LENGTH) return null;
	const blocks = /-----BEGIN ([A-Z0-9 ]+)-----\n[\s\S]*?\n-----END \1-----/g;
	let match: RegExpExecArray | null;
	while ((match = blocks.exec(value))) {
		if (!labels.test(match[1])) continue;
		const block = match[0];
		if (block.length > MAX_PEM_LENGTH) return null;
		if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(block)) return null;
		return `${block}\n`;
	}
	return null;
}

/**
 * Normalized PEM certificate (the first certificate in the input, so a chain
 * file yields its leaf), or null when there is no parseable X.509 certificate.
 */
export function normalizeCertificatePem(raw: string): string | null {
	const pem = extractPemBlock(raw, /^CERTIFICATE$/);
	if (!pem) return null;
	try {
		new crypto.X509Certificate(pem);
		return pem;
	} catch {
		return null;
	}
}

/** Normalized unencrypted PEM private key (PKCS#8 or PKCS#1), or null. */
export function normalizePrivateKeyPem(raw: string): string | null {
	const pem = extractPemBlock(raw, /^(RSA )?PRIVATE KEY$/);
	if (!pem) return null;
	try {
		crypto.createPrivateKey({ key: pem, format: "pem" });
		return pem;
	} catch {
		return null;
	}
}

export type PemFileStat = { mtimeMs: number; size: number; ino: number };

/** File identity used to notice rotation, or null when the path can't be stat'ed. */
export async function statPemFile(path: string): Promise<PemFileStat | null> {
	try {
		const stat = await fs.stat(path);
		return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
	} catch {
		return null;
	}
}

/**
 * Read a PEM from a mounted file (for `*_PATH` environment variables). Returns
 * null when the path is unset, unreadable, not a regular file or larger than
 * {@link MAX_PEM_INPUT_LENGTH}; never throws. The file is opened non-blocking
 * so a FIFO can't stall the request, and at most the limit plus one byte is
 * read.
 */
export async function readPemFile(path: string | undefined): Promise<string | null> {
	const target = (path || "").trim();
	if (!target) return null;
	let handle: FileHandle | undefined;
	try {
		handle = await fs.open(target, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_PEM_INPUT_LENGTH) return null;
		const buffer = Buffer.alloc(MAX_PEM_INPUT_LENGTH + 1);
		let length = 0;
		while (length < buffer.length) {
			const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		if (length > MAX_PEM_INPUT_LENGTH) return null;
		return buffer.subarray(0, length).toString("utf8");
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

export function parseEntraCertificate(
	certificatePem: string,
	privateKeyPem: string
): { ok: true; credentials: EntraCertificateCredentials } | { ok: false; error: EntraCertificateError } {
	const certText = normalizeCertificatePem(certificatePem);
	if (!certText) return { ok: false, error: "invalid_certificate" };
	const keyText = normalizePrivateKeyPem(privateKeyPem);
	if (!keyText) return { ok: false, error: "invalid_private_key" };

	const certificate = new crypto.X509Certificate(certText);
	const privateKey = crypto.createPrivateKey({ key: keyText, format: "pem" });
	// Entra certificate credentials are RSA; it rejects EC-signed assertions.
	if (privateKey.asymmetricKeyType !== "rsa") return { ok: false, error: "unsupported_key" };
	if (!certificate.checkPrivateKey(privateKey)) return { ok: false, error: "key_mismatch" };

	return {
		ok: true,
		credentials: {
			privateKey,
			// x5t is defined as the SHA-1 thumbprint (RFC 7515 section 4.1.7) and Entra
			// still requires it. It identifies the certificate; it is not a signature.
			x5t: base64url(crypto.createHash("sha1").update(certificate.raw).digest()),
			x5tS256: base64url(crypto.createHash("sha256").update(certificate.raw).digest()),
			validTo: new Date(certificate.validTo),
		},
	};
}

/** Signed RS256 client assertion for the Entra token endpoint. */
export function buildEntraClientAssertion(params: {
	clientId: string;
	tokenEndpoint: string;
	credentials: EntraCertificateCredentials;
	now?: number;
}): string {
	const issuedAt = Math.floor((params.now ?? Date.now()) / 1000);
	const header = {
		alg: "RS256",
		typ: "JWT",
		x5t: params.credentials.x5t,
		"x5t#S256": params.credentials.x5tS256,
	};
	const payload = {
		aud: params.tokenEndpoint,
		iss: params.clientId,
		sub: params.clientId,
		jti: crypto.randomUUID(),
		iat: issuedAt,
		nbf: issuedAt,
		exp: issuedAt + ASSERTION_LIFETIME_SECONDS,
	};
	const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
	const signature = crypto.sign("sha256", Buffer.from(signingInput), params.credentials.privateKey);
	return `${signingInput}.${base64url(signature)}`;
}

type TokenRequest = NonNullable<Exclude<TokenEndpointHandler, string>["request"]>;

/**
 * next-auth `token.request` for certificate credentials. The client is built
 * with `token_endpoint_auth_method: "none"` so openid-client sends only the
 * client ID; the signed assertion goes in the exchange body. openid-client's
 * `callback` still checks state, PKCE, nonce and the ID token signature.
 */
export function entraCertificateTokenRequest(
	clientId: string,
	credentials: EntraCertificateCredentials
): TokenRequest {
	return async ({ provider, params, checks, client }) => {
		const tokenEndpoint = client.issuer.metadata.token_endpoint;
		if (!tokenEndpoint) throw new Error(getMessage().AUTH_ENTRA_TOKEN_ENDPOINT_MISSING);
		const tokens = await client.callback(provider.callbackUrl as string, params, checks, {
			exchangeBody: {
				client_assertion_type: CLIENT_ASSERTION_TYPE,
				client_assertion: buildEntraClientAssertion({ clientId, tokenEndpoint, credentials }),
			},
		});
		return { tokens };
	};
}

export type PemSource = { kind: "absent" } | { kind: "value"; value: string } | { kind: "file"; path: string };

export type EntraCertificateFailure =
	| EntraCertificateError
	| "unreadable_certificate"
	| "unreadable_private_key";

export type EntraCertificateResolution =
	/** Neither the certificate nor the key is configured. */
	| { status: "absent" }
	/** One half is configured and valid, the other is not configured yet. */
	| { status: "incomplete" }
	| { status: "invalid"; error: EntraCertificateFailure }
	| { status: "ready"; credentials: EntraCertificateCredentials };

const EXPIRY_WARNING_MS = 30 * 24 * 60 * 60 * 1000;

type Half = { state: "absent" } | { state: "invalid"; error: EntraCertificateFailure } | { state: "valid"; pem: string };

async function resolveHalf(
	source: PemSource,
	normalize: (raw: string) => string | null,
	invalid: EntraCertificateFailure,
	unreadable: EntraCertificateFailure
): Promise<Half> {
	if (source.kind === "absent") return { state: "absent" };
	const raw = source.kind === "value" ? source.value : await readPemFile(source.path);
	if (raw === null) return { state: "invalid", error: unreadable };
	const pem = normalize(raw);
	return pem ? { state: "valid", pem } : { state: "invalid", error: invalid };
}

async function sourceIdentity(source: PemSource) {
	if (source.kind === "absent") return "absent";
	if (source.kind === "value") return `value:${crypto.createHash("sha256").update(source.value).digest("hex")}`;
	return `file:${source.path}:${JSON.stringify(await statPemFile(source.path))}`;
}

let cached: { key: string; result: Promise<EntraCertificateResolution> } | null = null;

/** Forget the cached resolution (tests). */
export function resetEntraCertificateCache() {
	cached = null;
}

function reportResolution(result: EntraCertificateResolution, now: number) {
	const messages = getMessage();
	if (result.status === "invalid") {
		console.error(messages.AUTH_ENTRA_CERTIFICATE_INVALID(result.error));
	} else if (result.status === "ready") {
		const expiry = result.credentials.validTo;
		if (expiry.getTime() <= now) {
			console.error(messages.AUTH_ENTRA_CERTIFICATE_EXPIRED(expiry.toISOString()));
		} else if (expiry.getTime() - now <= EXPIRY_WARNING_MS) {
			console.warn(messages.AUTH_ENTRA_CERTIFICATE_EXPIRING(expiry.toISOString()));
		}
	}
}

async function computeResolution(certificate: PemSource, privateKey: PemSource): Promise<EntraCertificateResolution> {
	const [cert, key] = await Promise.all([
		resolveHalf(certificate, normalizeCertificatePem, "invalid_certificate", "unreadable_certificate"),
		resolveHalf(privateKey, normalizePrivateKeyPem, "invalid_private_key", "unreadable_private_key"),
	]);
	if (cert.state === "invalid") return { status: "invalid", error: cert.error };
	if (key.state === "invalid") return { status: "invalid", error: key.error };
	if (cert.state === "absent" && key.state === "absent") return { status: "absent" };
	if (cert.state === "absent" || key.state === "absent") return { status: "incomplete" };
	const parsed = parseEntraCertificate(cert.pem, key.pem);
	return parsed.ok ? { status: "ready", credentials: parsed.credentials } : { status: "invalid", error: parsed.error };
}

/**
 * Resolve the certificate credentials from their selected sources. The result
 * is cached until a value or a file's identity (mtime, size, inode) changes, so
 * files are read and parsed once per rotation, and problems are logged once
 * (with a reason code, never PEM content) instead of on every auth request.
 */
export async function resolveEntraCertificate(
	certificate: PemSource,
	privateKey: PemSource,
	now: number = Date.now()
): Promise<EntraCertificateResolution> {
	const key = `${await sourceIdentity(certificate)}|${await sourceIdentity(privateKey)}`;
	if (cached?.key === key) return cached.result;
	const result = computeResolution(certificate, privateKey).then((resolution) => {
		reportResolution(resolution, now);
		return resolution;
	});
	cached = { key, result };
	return result;
}
