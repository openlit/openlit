/**
 * @jest-environment node
 */
jest.mock("@/lib/instance-env/public-host", () => ({ resolvesToPublicHost: jest.fn().mockResolvedValue(true) }));

import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import NextAuth, { type AuthOptions } from "next-auth";
import fixtures from "@/__tests__/fixtures/entra-certificate";
import { EntraEmulator } from "@/__tests__/fixtures/entra-emulator";
import { resetEntraCertificateCache } from "@/lib/auth/entra-certificate";
import { buildOAuthProviders } from "@/lib/auth/oauth-providers";

/**
 * Microsoft sign-in end to end: the providers OpenLIT builds run through
 * next-auth's own API handler (csrf, sign-in redirect, callback, session) against a
 * local emulator of the Entra v2.0 endpoints. The only change to the provider
 * is its discovery URL, which points at the emulator instead of
 * login.microsoftonline.com.
 */

const TENANT = "11111111-2222-3333-4444-555555555555";
const CLIENT_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const SECRET = "emulator~secret.value_123";
const ORIGIN = "http://localhost:3000";
const ENV_KEYS = [
	"AZURE_AD_CLIENT_ID",
	"AZURE_AD_CLIENT_SECRET",
	"AZURE_AD_TENANT_ID",
	"AZURE_AD_CLIENT_CERTIFICATE",
	"AZURE_AD_CLIENT_PRIVATE_KEY",
	"AZURE_AD_CLIENT_CERTIFICATE_PATH",
	"AZURE_AD_CLIENT_PRIVATE_KEY_PATH",
	"NEXTAUTH_URL",
];

type Jar = Map<string, string>;
type HandlerResult = { status: number; location?: string; body?: unknown };

/** Minimal Next.js pages-API request/response pair for next-auth's handler. */
async function invoke(
	options: AuthOptions,
	jar: Jar,
	segments: string[],
	method: string,
	query: Record<string, string> = {},
	body: Record<string, string> = {}
): Promise<HandlerResult> {
	const headers: Record<string, string | string[]> = {};
	const result: HandlerResult = { status: 200 };
	const res = {
		status(code: number) {
			result.status = code;
			return res;
		},
		getHeader: (name: string) => headers[name.toLowerCase()],
		setHeader(name: string, value: string | string[]) {
			headers[name.toLowerCase()] = value;
			if (name.toLowerCase() === "location") result.location = String(value);
			return res;
		},
		end: () => res,
		send(value: unknown) {
			result.body = value;
			return res;
		},
		json(value: unknown) {
			result.body = value;
			return res;
		},
	};
	const req = {
		method,
		query: { nextauth: segments, ...query },
		body,
		headers: { host: "localhost:3000", "x-forwarded-proto": "http" },
		cookies: Object.fromEntries(jar),
	};
	await NextAuth(req as never, res as never, options);
	const setCookie = headers["set-cookie"];
	for (const line of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
		const [pair] = line.split(";");
		const index = pair.indexOf("=");
		const name = pair.slice(0, index);
		const value = decodeURIComponent(pair.slice(index + 1));
		if (value && !/Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(line)) jar.set(name, value);
		else jar.delete(name);
	}
	if (typeof result.body === "string") {
		try {
			result.body = JSON.parse(result.body);
		} catch {
			// HTML page
		}
	}
	return result;
}

async function signIn(emulator: EntraEmulator, providers: AuthOptions["providers"]) {
	const azure = providers.find((provider) => provider.id === "azure-ad") as Record<string, unknown> | undefined;
	if (!azure) throw new Error("Microsoft provider was not built");
	expect(azure.wellKnown).toMatch(/^https:\/\/login\.microsoftonline\.com\//);
	azure.wellKnown = emulator.wellKnown;

	const options: AuthOptions = {
		providers,
		secret: "e2e-test-secret",
		session: { strategy: "jwt" },
		callbacks: { session: ({ session, token }) => ({ ...session, sub: token.sub }) },
		logger: { error: () => undefined, warn: () => undefined, debug: () => undefined },
	};
	const jar: Jar = new Map();
	const csrf = await invoke(options, jar, ["csrf"], "GET");
	const csrfToken = (csrf.body as { csrfToken: string }).csrfToken;
	const start = await invoke(options, jar, ["signin", "azure-ad"], "POST", {}, { csrfToken, callbackUrl: `${ORIGIN}/home` });
	expect(start.location).toContain(`${emulator.issuer.replace("/v2.0", "")}/oauth2/v2.0/authorize`);

	const callbackQuery = await emulator.authorize(start.location as string);
	const callback = await invoke(options, jar, ["callback", "azure-ad"], "GET", Object.fromEntries(callbackQuery));
	const session = await invoke(options, jar, ["session"], "GET");
	return { callback: { redirect: callback.location }, session: session.body as { user?: { email?: string; name?: string } } };
}

describe("Microsoft Entra ID sign-in against the emulator", () => {
	const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
	let emulator: EntraEmulator;

	beforeEach(async () => {
		for (const key of ENV_KEYS) delete process.env[key];
		process.env.NEXTAUTH_URL = ORIGIN;
		process.env.AZURE_AD_CLIENT_ID = CLIENT_ID;
		process.env.AZURE_AD_TENANT_ID = TENANT;
		resetEntraCertificateCache();
		emulator = new EntraEmulator(TENANT);
		await emulator.start();
	});

	afterEach(async () => {
		await emulator.stop();
	});

	afterAll(() => {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	describe("client secret", () => {
		it("signs in and creates a session for the directory user", async () => {
			emulator.register({ clientId: CLIENT_ID, secrets: [SECRET] });
			process.env.AZURE_AD_CLIENT_SECRET = SECRET;

			const { callback, session } = await signIn(emulator, await buildOAuthProviders({}));

			expect(callback.redirect).toBe(`${ORIGIN}/home`);
			expect(session.user).toMatchObject({ email: "ada@contoso.example", name: "Ada Lovelace" });
			expect(emulator.tokenRequests).toHaveLength(1);
			const [request] = emulator.tokenRequests;
			expect(request.status).toBe(200);
			// The secret goes to the token endpoint only, never in an assertion.
			const sentSecret =
				request.body.client_secret ??
				Buffer.from((request.authorization || "").replace(/^Basic /, ""), "base64").toString().split(":")[1];
			expect(decodeURIComponent(sentSecret)).toBe(SECRET);
			expect(request.body.client_assertion).toBeUndefined();
			// PKCE or state protects the code exchange.
			expect(request.body.code).toBeTruthy();
		});

		it("refuses the sign-in when Entra rejects the secret", async () => {
			emulator.register({ clientId: CLIENT_ID, secrets: ["the-real-secret"] });
			process.env.AZURE_AD_CLIENT_SECRET = SECRET;

			const { callback, session } = await signIn(emulator, await buildOAuthProviders({}));

			expect(emulator.tokenRequests[0]).toMatchObject({ status: 401, error: "AADSTS7000215" });
			expect(callback.redirect).toContain("error=OAuthCallback");
			expect(session.user).toBeUndefined();
		});

		it("uses a saved instance secret over the environment", async () => {
			emulator.register({ clientId: CLIENT_ID, secrets: ["saved-secret"] });
			process.env.AZURE_AD_CLIENT_SECRET = "stale-env-secret";

			const { session } = await signIn(emulator, await buildOAuthProviders({ AZURE_AD_CLIENT_SECRET: "saved-secret" }));

			expect(session.user?.email).toBe("ada@contoso.example");
		});
	});

	describe("certificate", () => {
		function expectDocumentedAssertion() {
			const request = emulator.tokenRequests[0];
			expect(request.status).toBe(200);
			expect(request.body.client_secret).toBeUndefined();
			expect(request.authorization).toBeUndefined();
			expect(request.assertionHeader).toEqual({
				alg: "PS256",
				typ: "JWT",
				"x5t#S256": crypto
					.createHash("sha256")
					.update(new crypto.X509Certificate(fixtures.certificate).raw)
					.digest("base64url"),
			});
			expect(request.assertionClaims).toMatchObject({
				aud: emulator.tokenEndpoint,
				iss: CLIENT_ID,
				sub: CLIENT_ID,
			});
		}

		it("signs in with inline PEM values, even with a stale secret configured", async () => {
			emulator.register({ clientId: CLIENT_ID, secrets: [], certificates: [fixtures.certificate] });
			process.env.AZURE_AD_CLIENT_SECRET = "retired-secret";
			process.env.AZURE_AD_CLIENT_CERTIFICATE = fixtures.certificate.replace(/\n/g, "\\n");
			process.env.AZURE_AD_CLIENT_PRIVATE_KEY = fixtures.privateKey;

			const { callback, session } = await signIn(emulator, await buildOAuthProviders({}));

			expect(callback.redirect).toBe(`${ORIGIN}/home`);
			expect(session.user?.email).toBe("ada@contoso.example");
			expectDocumentedAssertion();
		});

		it("signs in with the certificate and key from mounted files", async () => {
			emulator.register({ clientId: CLIENT_ID, certificates: [fixtures.certificate] });
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entra-e2e-"));
			try {
				fs.writeFileSync(path.join(dir, "tls.crt"), fixtures.certificate);
				fs.writeFileSync(path.join(dir, "tls.key"), fixtures.privateKey);
				process.env.AZURE_AD_CLIENT_CERTIFICATE_PATH = path.join(dir, "tls.crt");
				process.env.AZURE_AD_CLIENT_PRIVATE_KEY_PATH = path.join(dir, "tls.key");

				const { session } = await signIn(emulator, await buildOAuthProviders({}));

				expect(session.user?.email).toBe("ada@contoso.example");
				expectDocumentedAssertion();
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		});

		it("refuses the sign-in when the certificate is not registered on the app", async () => {
			const otherKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
			const { selfSignedCertificate } = jest.requireActual("@/__tests__/fixtures/entra-certificate");
			emulator.register({ clientId: CLIENT_ID, certificates: [selfSignedCertificate(otherKey)] });
			process.env.AZURE_AD_CLIENT_CERTIFICATE = fixtures.certificate;
			process.env.AZURE_AD_CLIENT_PRIVATE_KEY = fixtures.privateKey;

			const { callback, session } = await signIn(emulator, await buildOAuthProviders({}));

			expect(emulator.tokenRequests[0]).toMatchObject({ status: 401, error: "AADSTS700027" });
			expect(callback.redirect).toContain("error=OAuthCallback");
			expect(session.user).toBeUndefined();
		});

		it("turns Microsoft sign-in off instead of falling back to the secret when the key does not match", async () => {
			emulator.register({ clientId: CLIENT_ID, secrets: [SECRET], certificates: [fixtures.certificate] });
			process.env.AZURE_AD_CLIENT_SECRET = SECRET;
			process.env.AZURE_AD_CLIENT_CERTIFICATE = fixtures.certificate;
			process.env.AZURE_AD_CLIENT_PRIVATE_KEY = fixtures.otherPrivateKey;
			const error = jest.spyOn(console, "error").mockImplementation(() => undefined);

			const providers = await buildOAuthProviders({});

			expect(providers.find((provider) => provider.id === "azure-ad")).toBeUndefined();
			expect(emulator.tokenRequests).toHaveLength(0);
			error.mockRestore();
		});
	});
});
