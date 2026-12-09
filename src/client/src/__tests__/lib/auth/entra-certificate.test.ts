import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import fixtures, { selfSignedCertificate } from "@/__tests__/fixtures/entra-certificate";
import {
	buildEntraClientAssertion,
	CLIENT_ASSERTION_TYPE,
	entraCertificateTokenRequest,
	normalizeCertificatePem,
	normalizePrivateKeyPem,
	parseEntraCertificate,
	MAX_PEM_INPUT_LENGTH,
	readPemFile,
	resetEntraCertificateCache,
	resolveEntraCertificate,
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

	it("rejects malformed and mislabelled PEMs", () => {
		expect(normalizeCertificatePem("not a certificate")).toBeNull();
		expect(normalizeCertificatePem(fixtures.privateKey)).toBeNull();
		expect(normalizePrivateKeyPem(fixtures.certificate)).toBeNull();
		const broken = fixtures.certificate.replace(/[A-Za-z]{10}/, "##########");
		expect(normalizeCertificatePem(broken)).toBeNull();
		expect(normalizeCertificatePem("x".repeat(MAX_PEM_INPUT_LENGTH + 1))).toBeNull();
		expect(normalizePrivateKeyPem("-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----")).toBeNull();
	});

	it("takes the leaf from a chain and ignores openssl bag attributes", () => {
		const issuer = selfSignedCertificate(fixtures.privateKeyObject, { name: "issuer" });
		const leaf = fixtures.certificate.trim() + "\n";
		expect(normalizeCertificatePem(fixtures.certificate + issuer)).toBe(leaf);
		const bagged = `Bag Attributes\n    localKeyID: 01 02 03\nsubject=CN = openlit-test\n${fixtures.certificate}`;
		expect(normalizeCertificatePem(bagged)).toBe(leaf);
		const combined = `Bag Attributes\n    friendlyName: openlit\n${fixtures.privateKey}${fixtures.certificate}`;
		expect(normalizePrivateKeyPem(combined)).toBe(fixtures.privateKey.trim() + "\n");
		expect(normalizeCertificatePem(combined)).toBe(leaf);
	});

	it("derives the SHA-256 thumbprint from the certificate", () => {
		const der = new crypto.X509Certificate(fixtures.certificate).raw;
		const credentials = parsed();
		expect(credentials).not.toHaveProperty("x5t");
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

	it("signs a PS256 assertion carrying the SHA-256 thumbprint Entra documents", () => {
		const credentials = parsed();
		const now = Date.UTC(2026, 0, 1);
		const tokenEndpoint = "https://login.microsoftonline.com/contoso/oauth2/v2.0/token";
		const jwt = buildEntraClientAssertion({ clientId: "app-id", tokenEndpoint, credentials, now });
		const [header, payload, signature] = jwt.split(".");

		expect(decodeSegment(header)).toEqual({
			alg: "PS256",
			typ: "JWT",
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
			crypto.verify(
				"sha256",
				Buffer.from(`${header}.${payload}`),
				{ key: publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
				Buffer.from(signature, "base64url")
			)
		).toBe(true);
		// A PKCS#1 v1.5 (RS256) verifier must not accept it.
		expect(
			crypto.verify("sha256", Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, "base64url"))
		).toBe(false);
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

	describe("mounted files", () => {
		let dir: string;
		beforeEach(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "entra-"));
		});
		afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

		it("reads PEM files and ignores missing ones", async () => {
			const file = path.join(dir, "cert.pem");
			fs.writeFileSync(file, fixtures.certificate);
			expect(await readPemFile(file)).toBe(fixtures.certificate);
			expect(await readPemFile(path.join(dir, "missing.pem"))).toBeNull();
			expect(await readPemFile(undefined)).toBeNull();
		});

		it("refuses oversized files and paths that aren't regular files", async () => {
			const big = path.join(dir, "big.pem");
			fs.writeFileSync(big, "x".repeat(MAX_PEM_INPUT_LENGTH + 1));
			expect(await readPemFile(big)).toBeNull();
			expect(await readPemFile(dir)).toBeNull();
			if (process.platform !== "win32") {
				const fifo = path.join(dir, "pipe");
				execFileSync("mkfifo", [fifo]);
				expect(await readPemFile(fifo)).toBeNull();
			}
		});
	});

	describe("resolveEntraCertificate", () => {
		let dir: string;
		let errorSpy: jest.SpyInstance;
		let warnSpy: jest.SpyInstance;
		beforeEach(() => {
			resetEntraCertificateCache();
			dir = fs.mkdtempSync(path.join(os.tmpdir(), "entra-"));
			errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
			warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
		});
		afterEach(() => {
			fs.rmSync(dir, { recursive: true, force: true });
			errorSpy.mockRestore();
			warnSpy.mockRestore();
		});

		const value = (text: string) => ({ kind: "value" as const, value: text });
		const absent = { kind: "absent" as const };

		it("reports each half as absent, incomplete, invalid or ready", async () => {
			expect(await resolveEntraCertificate(absent, absent)).toEqual({ status: "absent" });
			expect(await resolveEntraCertificate(value(fixtures.certificate), absent)).toEqual({ status: "incomplete" });
			expect(await resolveEntraCertificate(value("bad"), absent)).toEqual({
				status: "invalid",
				error: "invalid_certificate",
			});
			expect(await resolveEntraCertificate(absent, { kind: "file", path: path.join(dir, "none") })).toEqual({
				status: "invalid",
				error: "unreadable_private_key",
			});
			const ready = await resolveEntraCertificate(value(fixtures.certificate), value(fixtures.privateKey));
			expect(ready.status).toBe("ready");
		});

		it("logs a reason code once per configuration, never PEM content", async () => {
			const cert = value(fixtures.certificate);
			const key = value(fixtures.otherPrivateKey);
			await resolveEntraCertificate(cert, key);
			await resolveEntraCertificate(cert, key);
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(String(errorSpy.mock.calls[0][0])).toContain("key_mismatch");
			expect(String(errorSpy.mock.calls[0][0])).not.toContain("-----BEGIN");
		});

		it("re-reads mounted files after they are rotated", async () => {
			const certPath = path.join(dir, "cert.pem");
			const keyPath = path.join(dir, "key.pem");
			fs.writeFileSync(certPath, fixtures.certificate);
			fs.writeFileSync(keyPath, fixtures.otherPrivateKey);
			const files = [{ kind: "file" as const, path: certPath }, { kind: "file" as const, path: keyPath }] as const;
			expect((await resolveEntraCertificate(...files)).status).toBe("invalid");

			fs.writeFileSync(keyPath, fixtures.privateKey);
			const later = new Date(Date.now() + 5000);
			fs.utimesSync(keyPath, later, later);
			expect((await resolveEntraCertificate(...files)).status).toBe("ready");
		});

		it("warns once when the certificate is expired or about to expire", async () => {
			const key = value(fixtures.privateKey);
			const soon = selfSignedCertificate(fixtures.privateKeyObject, { notAfterDays: 10 });
			await resolveEntraCertificate(value(soon), key);
			await resolveEntraCertificate(value(soon), key);
			expect(warnSpy).toHaveBeenCalledTimes(1);

			const expired = selfSignedCertificate(fixtures.privateKeyObject, { notBeforeDays: -10, notAfterDays: -1 });
			expect((await resolveEntraCertificate(value(expired), key)).status).toBe("ready");
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(warnSpy).toHaveBeenCalledTimes(1);

			await resolveEntraCertificate(value(fixtures.certificate), key);
			expect(warnSpy).toHaveBeenCalledTimes(1);
			expect(errorSpy).toHaveBeenCalledTimes(1);
		});
	});
});
