jest.mock("@/lib/instance-env/public-host", () => ({ resolvesToPublicHost: jest.fn() }));

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import fixtures from "@/__tests__/fixtures/entra-certificate";
import { resolvesToPublicHost } from "@/lib/instance-env/public-host";
import { resetEntraCertificateCache } from "@/lib/auth/entra-certificate";
import {
	buildOAuthProviders,
	emailFromProfile,
	isEmailExplicitlyUnverified,
	isEmailVouched,
	oauthProfilePatch,
} from "@/lib/auth/oauth-providers";

function providerById(providers: Awaited<ReturnType<typeof buildOAuthProviders>>, id: string) {
	return providers.find((provider) => provider.id === id);
}

describe("oauth providers", () => {
	const keys = [
		"GOOGLE_CLIENT_ID",
		"GOOGLE_CLIENT_SECRET",
		"GITHUB_CLIENT_ID",
		"GITHUB_CLIENT_SECRET",
		"AZURE_AD_CLIENT_ID",
		"AZURE_AD_CLIENT_SECRET",
		"AZURE_AD_TENANT_ID",
		"AZURE_AD_CLIENT_CERTIFICATE",
		"AZURE_AD_CLIENT_PRIVATE_KEY",
		"AZURE_AD_CLIENT_CERTIFICATE_PATH",
		"AZURE_AD_CLIENT_PRIVATE_KEY_PATH",
		"OKTA_CLIENT_ID",
		"OKTA_CLIENT_SECRET",
		"OKTA_ISSUER",
	];
	const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

	beforeEach(() => {
		for (const key of keys) delete process.env[key];
		(resolvesToPublicHost as jest.Mock).mockReset().mockResolvedValue(true);
	});

	it("leaves Okta off when the issuer resolves to a private address", async () => {
		process.env.OKTA_CLIENT_ID = "okta-client";
		process.env.OKTA_CLIENT_SECRET = "okta-secret";
		process.env.OKTA_ISSUER = "https://acme.okta.com/oauth2/default";
		(resolvesToPublicHost as jest.Mock).mockResolvedValue(false);
		await expect(buildOAuthProviders({})).resolves.toEqual([]);
		expect(resolvesToPublicHost).toHaveBeenCalledWith("acme.okta.com");
	});

	afterAll(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	it("stays empty until a provider has the required values", async () => {
		await expect(buildOAuthProviders({})).resolves.toEqual([]);
		process.env.AZURE_AD_CLIENT_ID = "azure-client";
		await expect(buildOAuthProviders({})).resolves.toEqual([]);
		process.env.OKTA_CLIENT_ID = "okta-client";
		process.env.OKTA_CLIENT_SECRET = "okta-secret";
		await expect(buildOAuthProviders({})).resolves.toEqual([]);
	});

	it("enables microsoft and okta from environment variables", async () => {
		process.env.AZURE_AD_CLIENT_ID = "azure-client";
		process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";
		process.env.OKTA_CLIENT_ID = "okta-client";
		process.env.OKTA_CLIENT_SECRET = "okta-secret";
		process.env.OKTA_ISSUER = "https://acme.okta.com/oauth2/default/";

		const providers = await buildOAuthProviders({});
		expect(providers.map((provider) => provider.id)).toEqual(["azure-ad", "okta"]);
		expect(providerById(providers, "azure-ad")?.options).toMatchObject({
			clientId: "azure-client",
			tenantId: "common",
		});
		expect(providerById(providers, "okta")).toMatchObject({
			wellKnown: "https://acme.okta.com/oauth2/default/.well-known/openid-configuration",
		});
	});

	it("prefers a saved instance value over the deployment environment", async () => {
		process.env.GOOGLE_CLIENT_ID = "env-client";
		process.env.GOOGLE_CLIENT_SECRET = "env-secret";

		const providers = await buildOAuthProviders({
			GOOGLE_CLIENT_ID: "saved-client",
			GOOGLE_CLIENT_SECRET: "saved-secret",
		});
		expect(providerById(providers, "google")?.options).toMatchObject({
			clientId: "saved-client",
			clientSecret: "saved-secret",
		});
	});

	it("does not enable a provider when the saved value is invalid", async () => {
		process.env.OKTA_CLIENT_ID = "okta-client";
		process.env.OKTA_CLIENT_SECRET = "okta-secret";
		process.env.OKTA_ISSUER = "https://acme.okta.com";

		await expect(buildOAuthProviders({ OKTA_ISSUER: "http://localhost" })).resolves.toEqual([]);
	});

	it("reads microsoft and github profile fields", () => {
		expect(emailFromProfile({ preferred_username: "Ada@Example.com" })).toBe("ada@example.com");
		expect(emailFromProfile({ email: "not-an-email" })).toBeNull();
		expect(oauthProfilePatch("github", { login: "ada", avatar_url: "https://example.com/a.png" })).toEqual({
			name: "ada",
			image: "https://example.com/a.png",
		});
		expect(oauthProfilePatch("azure-ad", { name: "Ada Lovelace", picture: "https://example.com/ada.png" })).toEqual({
			name: "Ada Lovelace",
			image: "https://example.com/ada.png",
		});
	});

	it("only vouches for emails the provider has verified", () => {
		expect(isEmailVouched("google", { email_verified: true })).toBe(true);
		expect(isEmailVouched("google", { email_verified: false })).toBe(false);
		expect(isEmailVouched("google", {})).toBe(false);
		expect(isEmailVouched("okta", { email_verified: "true" })).toBe(true);
		expect(isEmailVouched("okta", {})).toBe(false);
		expect(isEmailVouched("github", {})).toBe(true);
		expect(isEmailVouched("azure-ad", { email: "a@b.com" }, { emailTrusted: false })).toBe(false);
		expect(isEmailVouched("azure-ad", { email: "a@b.com" }, { emailTrusted: true })).toBe(true);
		expect(isEmailVouched("unknown", { email_verified: true })).toBe(false);
		expect(isEmailExplicitlyUnverified({ email_verified: false })).toBe(true);
		expect(isEmailExplicitlyUnverified({})).toBe(false);
	});

	it("never trusts Microsoft emails when any tenant may sign in", async () => {
		process.env.AZURE_AD_CLIENT_ID = "azure-client";
		process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";
		const claims = { sub: "s", email: "user@openlit.io", name: "Attacker" };

		for (const tenant of [undefined, "common", "organizations", "consumers"]) {
			if (tenant) process.env.AZURE_AD_TENANT_ID = tenant;
			else delete process.env.AZURE_AD_TENANT_ID;
			const azure = providerById(await buildOAuthProviders({}), "azure-ad") as any;
			const user = await azure.options.profile(claims, {});
			expect(user.emailTrusted).toBe(false);
		}

		process.env.AZURE_AD_TENANT_ID = "contoso.onmicrosoft.com";
		const single = providerById(await buildOAuthProviders({}), "azure-ad") as any;
		expect(await single.options.profile(claims, {})).toMatchObject({ emailTrusted: true });
	});
	describe("microsoft certificate credentials", () => {
		let errorSpy: jest.SpyInstance;
		beforeEach(() => {
			resetEntraCertificateCache();
			errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
			process.env.AZURE_AD_CLIENT_ID = "azure-client";
			process.env.AZURE_AD_TENANT_ID = "contoso.onmicrosoft.com";
		});
		afterEach(() => errorSpy.mockRestore());

		function azureOptions(providers: Awaited<ReturnType<typeof buildOAuthProviders>>) {
			return (providerById(providers, "azure-ad") as any)?.options;
		}

		it("signs in with a certificate and no client secret", async () => {
			const options = azureOptions(
				await buildOAuthProviders({
					AZURE_AD_CLIENT_CERTIFICATE: fixtures.certificate,
					AZURE_AD_CLIENT_PRIVATE_KEY: fixtures.privateKey,
				})
			);
			expect(options).toMatchObject({
				clientId: "azure-client",
				clientSecret: "",
				tenantId: "contoso.onmicrosoft.com",
				client: { token_endpoint_auth_method: "none" },
			});
			expect(typeof options.token.request).toBe("function");
			expect(JSON.stringify(options)).not.toContain("PRIVATE KEY");
		});

		it("prefers the certificate when a client secret is also set", async () => {
			process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";
			process.env.AZURE_AD_CLIENT_CERTIFICATE = fixtures.certificate.trim().replace(/\n/g, "\\n");
			process.env.AZURE_AD_CLIENT_PRIVATE_KEY = fixtures.privateKey;
			const options = azureOptions(await buildOAuthProviders({}));
			expect(options.clientSecret).toBe("");
			expect(options.client).toEqual({ token_endpoint_auth_method: "none" });
		});

		function mount(files: Record<string, string>) {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entra-"));
			for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
			return dir;
		}

		it("signs with the certificate and key from mounted files", async () => {
			const dir = mount({ "cert.pem": fixtures.certificate, "key.pem": fixtures.privateKey });
			process.env.AZURE_AD_CLIENT_CERTIFICATE_PATH = path.join(dir, "cert.pem");
			process.env.AZURE_AD_CLIENT_PRIVATE_KEY_PATH = path.join(dir, "key.pem");
			const options = azureOptions(await buildOAuthProviders({}));
			fs.rmSync(dir, { recursive: true, force: true });

			const callback = jest.fn().mockResolvedValue({ access_token: "at" });
			await options.token.request({
				provider: { callbackUrl: "https://openlit.example/api/auth/callback/azure-ad" },
				params: { code: "c" },
				checks: {},
				client: { issuer: { metadata: { token_endpoint: "https://login.example/token" } }, callback },
			});
			const assertion: string = callback.mock.calls[0][3].exchangeBody.client_assertion;
			const [header, payload, signature] = assertion.split(".");
			const certificate = new crypto.X509Certificate(fixtures.certificate);
			// x5t is the SHA-1 certificate thumbprint defined by RFC 7515; Entra requires it.
			expect(JSON.parse(Buffer.from(header, "base64url").toString()).x5t).toBe(
				crypto.createHash("sha1").update(certificate.raw).digest("base64url")
			);
			expect(
				crypto.verify(
					"sha256",
					Buffer.from(`${header}.${payload}`),
					certificate.publicKey,
					Buffer.from(signature, "base64url")
				)
			).toBe(true);
		});

		it("never falls back to a mounted pair when an inline value is invalid", async () => {
			const dir = mount({ "cert.pem": fixtures.certificate, "key.pem": fixtures.privateKey });
			process.env.AZURE_AD_CLIENT_CERTIFICATE_PATH = path.join(dir, "cert.pem");
			process.env.AZURE_AD_CLIENT_PRIVATE_KEY_PATH = path.join(dir, "key.pem");
			process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";

			process.env.AZURE_AD_CLIENT_CERTIFICATE = "not a certificate";
			expect(providerById(await buildOAuthProviders({}), "azure-ad")).toBeUndefined();
			delete process.env.AZURE_AD_CLIENT_CERTIFICATE;

			expect(
				providerById(await buildOAuthProviders({ AZURE_AD_CLIENT_PRIVATE_KEY: "not a key" }), "azure-ad")
			).toBeUndefined();
			expect(String(errorSpy.mock.calls[0][0])).toContain("invalid_certificate");
			expect(String(errorSpy.mock.calls[1][0])).toContain("invalid_private_key");
			fs.rmSync(dir, { recursive: true, force: true });
		});

		it("turns Microsoft off when a single configured half is unusable", async () => {
			process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";
			expect(
				providerById(await buildOAuthProviders({ AZURE_AD_CLIENT_CERTIFICATE: "garbage" }), "azure-ad")
			).toBeUndefined();

			process.env.AZURE_AD_CLIENT_PRIVATE_KEY_PATH = path.join(os.tmpdir(), "openlit-missing-key.pem");
			expect(providerById(await buildOAuthProviders({}), "azure-ad")).toBeUndefined();
			expect(String(errorSpy.mock.calls[1][0])).toContain("unreadable_private_key");
		});

		it("doesn't read certificate files until Microsoft has a client ID", async () => {
			delete process.env.AZURE_AD_CLIENT_ID;
			process.env.AZURE_AD_CLIENT_CERTIFICATE_PATH = path.join(os.tmpdir(), "openlit-missing-cert.pem");
			expect(providerById(await buildOAuthProviders({}), "azure-ad")).toBeUndefined();
			expect(errorSpy).not.toHaveBeenCalled();
		});

		it("turns Microsoft off instead of falling back when the pair does not match", async () => {
			process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";
			const providers = await buildOAuthProviders({
				AZURE_AD_CLIENT_CERTIFICATE: fixtures.certificate,
				AZURE_AD_CLIENT_PRIVATE_KEY: fixtures.otherPrivateKey,
			});
			expect(providerById(providers, "azure-ad")).toBeUndefined();
			expect(errorSpy).toHaveBeenCalledTimes(1);
			expect(String(errorSpy.mock.calls[0][0])).not.toContain("PRIVATE KEY");
		});

		it("keeps using the secret while only half of the certificate pair is set", async () => {
			process.env.AZURE_AD_CLIENT_SECRET = "azure-secret";
			const options = azureOptions(
				await buildOAuthProviders({ AZURE_AD_CLIENT_CERTIFICATE: fixtures.certificate })
			);
			expect(options).toMatchObject({ clientSecret: "azure-secret" });
			expect(options.token).toBeUndefined();
		});
	});
});
