import crypto, { type KeyObject } from "crypto";
import { readFileSync } from "fs";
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

const MAX_PEM_LENGTH = 16384;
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
 * `.env` files and container environments), and reject anything that is not a
 * single PEM block of the expected kind.
 */
function normalizePemText(raw: string, labels: RegExp): string | null {
	if (typeof raw !== "string") return null;
	const value = raw.replace(/\\r\\n|\\n/g, "\n").replace(/\r\n/g, "\n").trim();
	if (!value || value.length > MAX_PEM_LENGTH) return null;
	if (/[\u0000-\u0008\u000B-\u001F\u007F]/.test(value)) return null;
	const begin = value.match(/^-----BEGIN ([A-Z ]+)-----\n/);
	if (!begin || !labels.test(begin[1])) return null;
	if (!value.endsWith(`-----END ${begin[1]}-----`)) return null;
	if ((value.match(/-----BEGIN /g) || []).length !== 1) return null;
	return `${value}\n`;
}

/** Normalized PEM certificate, or null when it is not a parseable X.509 certificate. */
export function normalizeCertificatePem(raw: string): string | null {
	const pem = normalizePemText(raw, /^CERTIFICATE$/);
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
	const pem = normalizePemText(raw, /^(RSA )?PRIVATE KEY$/);
	if (!pem) return null;
	try {
		crypto.createPrivateKey({ key: pem, format: "pem" });
		return pem;
	} catch {
		return null;
	}
}

/**
 * Read a PEM from a mounted file (for `*_PATH` environment variables). Returns
 * null when the path is unset or unreadable; never throws.
 */
export function readPemFile(path: string | undefined): string | null {
	const target = (path || "").trim();
	if (!target) return null;
	try {
		const text = readFileSync(target, "utf8");
		return text.length > MAX_PEM_LENGTH ? null : text;
	} catch {
		return null;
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
