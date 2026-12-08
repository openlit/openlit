import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import fixtures from "@/__tests__/fixtures/entra-certificate.json";
import {
	buildEntraClientAssertion,
	CLIENT_ASSERTION_TYPE,
	entraCertificateTokenRequest,
	normalizeCertificatePem,
	normalizePrivateKeyPem,
	parseEntraCertificate,
	readPemFile,
} from "@/lib/auth/entra-certificate";

function decodeSegment(segment: string) {
	return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function parsed() {
	const result = parseEntraCertificate(fixtures.certificate, fixtures.privateKey);
	if (!result.ok) throw new Error(result.error);
	return result.credentials;
}

describe("entra certificate credentials", () => {
	it("accepts PEMs with real or escaped newlines", () => {
		expect(normalizeCertificatePem(fixtures.certificate)).toBe(fixtures.certificate.trim() + "\n");
		const escaped = fixtures.privateKey.trim().replace(/\n/g, "\\n");
		expect(normalizePrivateKeyPem(escaped)).toBe(fixtures.privateKey.trim() + "\n");
		expect(normalizePrivateKeyPem(fixtures.otherPrivateKey)).not.toBeNull();
	});

	it("rejects malformed, mislabelled and bundled PEMs", () => {
		expect(normalizeCertificatePem("not a certificate")).toBeNull();
		expect(normalizeCertificatePem(fixtures.privateKey)).toBeNull();
		expect(normalizePrivateKeyPem(fixtures.certificate)).toBeNull();
		expect(normalizeCertificatePem(fixtures.certificate + fixtures.certificate)).toBeNull();
		const broken = fixtures.certificate.replace(/[A-Za-z]{10}/, "##########");
		expect(normalizeCertificatePem(broken)).toBeNull();
		expect(normalizeCertificatePem("x".repeat(20000))).toBeNull();
	});

	it("derives the SHA-1 and SHA-256 thumbprints from the certificate", () => {
		const der = new crypto.X509Certificate(fixtures.certificate).raw;
		const credentials = parsed();
		expect(credentials.x5t).toBe(crypto.createHash("sha1").update(der).digest("base64url"));
		expect(credentials.x5tS256).toBe(crypto.createHash("sha256").update(der).digest("base64url"));
		expect(credentials.validTo.getTime()).toBeGreaterThan(Date.now());
	});

	it("reports invalid, mismatched and non-RSA credentials", () => {
		expect(parseEntraCertificate("bad", fixtures.privateKey)).toEqual({ ok: false, error: "invalid_certificate" });
		expect(parseEntraCertificate(fixtures.certificate, "bad")).toEqual({ ok: false, error: "invalid_private_key" });
		expect(parseEntraCertificate(fixtures.certificate, fixtures.otherPrivateKey)).toEqual({
			ok: false,
			error: "key_mismatch",
		});
		expect(parseEntraCertificate(fixtures.ecCertificate, fixtures.ecPrivateKey)).toEqual({
			ok: false,
			error: "unsupported_key",
		});
	});

	it("signs an RS256 assertion carrying the thumbprints Entra requires", () => {
		const credentials = parsed();
		const now = Date.UTC(2026, 0, 1);
		const tokenEndpoint = "https://login.microsoftonline.com/contoso/oauth2/v2.0/token";
		const jwt = buildEntraClientAssertion({ clientId: "app-id", tokenEndpoint, credentials, now });
		const [header, payload, signature] = jwt.split(".");

		expect(decodeSegment(header)).toEqual({
			alg: "RS256",
			typ: "JWT",
			x5t: credentials.x5t,
			"x5t#S256": credentials.x5tS256,
		});
		const claims = decodeSegment(payload);
		expect(claims).toMatchObject({
			aud: tokenEndpoint,
			iss: "app-id",
			sub: "app-id",
			iat: now / 1000,
			nbf: now / 1000,
			exp: now / 1000 + 300,
		});
		expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);

		const publicKey = new crypto.X509Certificate(fixtures.certificate).publicKey;
		expect(
			crypto.verify("sha256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url"))
		).toBe(true);
	});

	it("sends the assertion through openid-client's validated callback", async () => {
		const callback = jest.fn().mockResolvedValue({ access_token: "at", id_token: "it" });
		const request = entraCertificateTokenRequest("app-id", parsed());
		const result = await request({
			provider: { callbackUrl: "https://openlit.example/api/auth/callback/azure-ad" },
			params: { code: "abc", state: "s" },
			checks: { nonce: "n" },
			client: {
				issuer: { metadata: { token_endpoint: "https://login.microsoftonline.com/t/oauth2/v2.0/token" } },
				callback,
			},
		} as never);

		expect(result).toEqual({ tokens: { access_token: "at", id_token: "it" } });
		const [redirect, params, checks, extras] = callback.mock.calls[0];
		expect(redirect).toBe("https://openlit.example/api/auth/callback/azure-ad");
		expect(params).toEqual({ code: "abc", state: "s" });
		expect(checks).toEqual({ nonce: "n" });
		expect(extras.exchangeBody.client_assertion_type).toBe(CLIENT_ASSERTION_TYPE);
		const claims = decodeSegment(extras.exchangeBody.client_assertion.split(".")[1]);
		expect(claims.aud).toBe("https://login.microsoftonline.com/t/oauth2/v2.0/token");
	});

	it("reads PEM files and ignores missing ones", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entra-"));
		const file = path.join(dir, "cert.pem");
		fs.writeFileSync(file, fixtures.certificate);
		expect(readPemFile(file)).toBe(fixtures.certificate);
		expect(readPemFile(path.join(dir, "missing.pem"))).toBeNull();
		expect(readPemFile(undefined)).toBeNull();
		fs.rmSync(dir, { recursive: true, force: true });
	});
});
