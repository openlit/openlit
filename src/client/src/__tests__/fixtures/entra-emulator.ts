import crypto, { type KeyObject } from "crypto";
import http from "http";
import type { AddressInfo } from "net";

/**
 * A local stand-in for the Microsoft identity platform v2.0 endpoints, for
 * testing sign-in end to end without a tenant. It follows the documented shape:
 *
 * - OIDC discovery: https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc
 * - Authorization code + PKCE: https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow
 * - Client secret and certificate credentials:
 *   https://learn.microsoft.com/en-us/entra/identity-platform/certificate-credentials
 * - Error codes: https://learn.microsoft.com/en-us/entra/identity-platform/reference-error-codes
 *
 * The token endpoint accepts a client secret (body or HTTP Basic) or a signed
 * client assertion, and rejects them the way Entra does. Every token request is
 * recorded so tests can inspect what the client actually sent.
 */

export type EntraUser = { oid: string; name: string; preferredUsername: string; email?: string };

export type EntraApp = {
	clientId: string;
	/** Client secrets registered on the app. */
	secrets?: string[];
	/** PEM certificates registered on the app (public part only). */
	certificates?: string[];
};

export type TokenRequestRecord = {
	body: Record<string, string>;
	authorization?: string;
	assertionHeader?: Record<string, unknown>;
	assertionClaims?: Record<string, unknown>;
	status: number;
	error?: string;
};

type PendingCode = {
	clientId: string;
	redirectUri: string;
	nonce?: string;
	codeChallenge?: string;
	codeChallengeMethod?: string;
	scope: string;
	user: EntraUser;
	expiresAt: number;
};

function base64url(input: Buffer | string) {
	return Buffer.from(input).toString("base64url");
}

function decodeJson(segment: string): Record<string, unknown> | null {
	try {
		const value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
		return value && typeof value === "object" ? value : null;
	} catch {
		return null;
	}
}

function thumbprint(pem: string, algorithm: "sha1" | "sha256") {
	return crypto.createHash(algorithm).update(new crypto.X509Certificate(pem).raw).digest("base64url");
}

async function readBody(req: http.IncomingMessage) {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
}

export class EntraEmulator {
	readonly tenantId: string;
	readonly signingKey: KeyObject;
	readonly kid = "emulator-key-1";
	readonly tokenRequests: TokenRequestRecord[] = [];
	private readonly apps = new Map<string, EntraApp>();
	private readonly codes = new Map<string, PendingCode>();
	private readonly usedJti = new Set<string>();
	private server?: http.Server;
	private base = "";
	/** The user who "signs in" at the authorize endpoint. */
	user: EntraUser = {
		oid: "00000000-0000-0000-0000-0000000000a1",
		name: "Ada Lovelace",
		preferredUsername: "ada@contoso.example",
	};

	constructor(tenantId: string) {
		this.tenantId = tenantId;
		this.signingKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
	}

	register(app: EntraApp) {
		this.apps.set(app.clientId, app);
	}

	get issuer() {
		return `${this.base}/${this.tenantId}/v2.0`;
	}

	get wellKnown() {
		return `${this.issuer}/.well-known/openid-configuration`;
	}

	get tokenEndpoint() {
		return `${this.base}/${this.tenantId}/oauth2/v2.0/token`;
	}

	async start() {
		this.server = http.createServer((req, res) => {
			this.handle(req, res).catch((error) => {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ error: "server_error", error_description: String(error) }));
			});
		});
		await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
		this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
	}

	async stop() {
		await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
	}

	/**
	 * Play the user's part at the authorize endpoint: follow the URL the client
	 * redirected to and return the callback query (code and state, or error).
	 */
	async authorize(url: string): Promise<URLSearchParams> {
		const response = await fetch(url, { redirect: "manual" });
		const location = response.headers.get("location");
		if (response.status !== 302 || !location) {
			throw new Error(`authorize returned ${response.status}: ${await response.text()}`);
		}
		return new URL(location).searchParams;
	}

	private json(res: http.ServerResponse, status: number, body: unknown) {
		res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
		res.end(JSON.stringify(body));
	}

	private oauthError(
		res: http.ServerResponse,
		record: TokenRequestRecord,
		status: number,
		error: string,
		code: number,
		description: string
	) {
		record.status = status;
		record.error = `AADSTS${code}`;
		this.json(res, status, {
			error,
			error_description: `AADSTS${code}: ${description}`,
			error_codes: [code],
			timestamp: new Date().toISOString(),
			trace_id: crypto.randomUUID(),
			correlation_id: crypto.randomUUID(),
		});
	}

	private async handle(req: http.IncomingMessage, res: http.ServerResponse) {
		const url = new URL(req.url || "/", this.base);
		const prefix = `/${this.tenantId}`;
		if (req.method === "GET" && url.pathname === `${prefix}/v2.0/.well-known/openid-configuration`) {
			return this.json(res, 200, {
				issuer: this.issuer,
				authorization_endpoint: `${this.base}${prefix}/oauth2/v2.0/authorize`,
				token_endpoint: this.tokenEndpoint,
				jwks_uri: `${this.base}${prefix}/discovery/v2.0/keys`,
				response_types_supported: ["code", "id_token", "code id_token", "id_token token"],
				response_modes_supported: ["query", "fragment", "form_post"],
				subject_types_supported: ["pairwise"],
				id_token_signing_alg_values_supported: ["RS256"],
				token_endpoint_auth_methods_supported: ["client_secret_post", "private_key_jwt", "client_secret_basic"],
				scopes_supported: ["openid", "profile", "email", "offline_access"],
				claims_supported: ["sub", "iss", "aud", "exp", "iat", "nonce", "name", "preferred_username", "oid", "tid", "ver", "email"],
				tenant_region_scope: "WW",
			});
		}
		if (req.method === "GET" && url.pathname === `${prefix}/discovery/v2.0/keys`) {
			const jwk = crypto.createPublicKey(this.signingKey).export({ format: "jwk" });
			return this.json(res, 200, { keys: [{ kty: "RSA", use: "sig", kid: this.kid, n: jwk.n, e: jwk.e }] });
		}
		if (req.method === "GET" && url.pathname === `${prefix}/oauth2/v2.0/authorize`) {
			return this.authorizeEndpoint(url, res);
		}
		if (req.method === "POST" && url.pathname === `${prefix}/oauth2/v2.0/token`) {
			return this.tokenEndpointHandler(req, res);
		}
		this.json(res, 404, { error: "not_found" });
	}

	private authorizeEndpoint(url: URL, res: http.ServerResponse) {
		const q = url.searchParams;
		const clientId = q.get("client_id") || "";
		const redirectUri = q.get("redirect_uri") || "";
		if (!this.apps.has(clientId)) {
			return this.json(res, 400, { error: "unauthorized_client", error_description: "AADSTS700016: Application not found in the directory." });
		}
		if (q.get("response_type") !== "code" || !(q.get("scope") || "").split(" ").includes("openid")) {
			return this.json(res, 400, { error: "invalid_request", error_description: "AADSTS900144: unsupported request." });
		}
		const code = base64url(crypto.randomBytes(32));
		this.codes.set(code, {
			clientId,
			redirectUri,
			nonce: q.get("nonce") || undefined,
			codeChallenge: q.get("code_challenge") || undefined,
			codeChallengeMethod: q.get("code_challenge_method") || undefined,
			scope: q.get("scope") || "",
			user: this.user,
			expiresAt: Date.now() + 10 * 60 * 1000,
		});
		const target = new URL(redirectUri);
		target.searchParams.set("code", code);
		const state = q.get("state");
		if (state) target.searchParams.set("state", state);
		target.searchParams.set("session_state", crypto.randomUUID());
		res.writeHead(302, { location: target.toString() });
		res.end();
	}

	private async tokenEndpointHandler(req: http.IncomingMessage, res: http.ServerResponse) {
		const body = await readBody(req);
		const record: TokenRequestRecord = { body, authorization: req.headers.authorization, status: 0 };
		this.tokenRequests.push(record);

		let clientId = body.client_id || "";
		let secret = body.client_secret;
		const basic = req.headers.authorization?.match(/^Basic (.+)$/i);
		if (basic) {
			const [id, pass] = Buffer.from(basic[1], "base64").toString("utf8").split(":");
			clientId = decodeURIComponent(id);
			secret = decodeURIComponent(pass ?? "");
		}

		const app = this.apps.get(clientId);
		if (!app) return this.oauthError(res, record, 400, "unauthorized_client", 700016, "Application not found in the directory.");

		if (body.client_assertion || body.client_assertion_type) {
			const failure = this.verifyAssertion(app, body, record);
			if (failure) return this.oauthError(res, record, 401, "invalid_client", failure.code, failure.description);
		} else if (secret !== undefined && secret !== "") {
			if (!(app.secrets || []).includes(secret)) {
				return this.oauthError(res, record, 401, "invalid_client", 7000215, "Invalid client secret provided.");
			}
		} else {
			return this.oauthError(
				res,
				record,
				401,
				"invalid_client",
				7000218,
				"The request body must contain the following parameter: 'client_assertion' or 'client_secret'."
			);
		}

		if (body.grant_type !== "authorization_code") {
			return this.oauthError(res, record, 400, "unsupported_grant_type", 70003, "The app requested an unsupported grant type.");
		}
		const pending = this.codes.get(body.code || "");
		this.codes.delete(body.code || "");
		if (!pending || pending.expiresAt < Date.now() || pending.clientId !== clientId) {
			return this.oauthError(res, record, 400, "invalid_grant", 70008, "The provided authorization code or refresh token has expired or was already redeemed.");
		}
		if (pending.redirectUri !== body.redirect_uri) {
			return this.oauthError(res, record, 400, "invalid_grant", 50148, "The redirect_uri does not match the one used in the authorization request.");
		}
		if (pending.codeChallenge) {
			const verifier = body.code_verifier || "";
			const computed =
				pending.codeChallengeMethod === "S256"
					? crypto.createHash("sha256").update(verifier).digest("base64url")
					: verifier;
			if (computed !== pending.codeChallenge) {
				return this.oauthError(res, record, 400, "invalid_grant", 501481, "The Code_Verifier does not match the code_challenge supplied in the authorization request.");
			}
		}

		record.status = 200;
		this.json(res, 200, {
			token_type: "Bearer",
			scope: pending.scope,
			expires_in: 3599,
			ext_expires_in: 3599,
			access_token: base64url(crypto.randomBytes(24)),
			id_token: this.idToken(clientId, pending),
		});
	}

	private verifyAssertion(
		app: EntraApp,
		body: Record<string, string>,
		record: TokenRequestRecord
	): { code: number; description: string } | null {
		if (body.client_assertion_type !== "urn:ietf:params:oauth:client-assertion-type:jwt-bearer") {
			return { code: 50027, description: "Invalid client_assertion_type." };
		}
		const parts = (body.client_assertion || "").split(".");
		const header = parts.length === 3 ? decodeJson(parts[0]) : null;
		const claims = parts.length === 3 ? decodeJson(parts[1]) : null;
		if (!header || !claims) return { code: 50027, description: "JWT token is invalid or malformed." };
		record.assertionHeader = header;
		record.assertionClaims = claims;

		const certificates = app.certificates || [];
		const byS256 = typeof header["x5t#S256"] === "string" ? certificates.find((pem) => thumbprint(pem, "sha256") === header["x5t#S256"]) : undefined;
		const byS1 = typeof header.x5t === "string" ? certificates.find((pem) => thumbprint(pem, "sha1") === header.x5t) : undefined;
		const certificate = byS256 || byS1;
		if (!certificate) {
			return { code: 700027, description: "The certificate with identifier used to sign the client assertion is not registered on application." };
		}

		const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`);
		const signature = Buffer.from(parts[2], "base64url");
		const publicKey = new crypto.X509Certificate(certificate).publicKey;
		const valid =
			header.alg === "PS256"
				? crypto.verify("sha256", signingInput, { key: publicKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, signature)
				: header.alg === "RS256"
					? crypto.verify("sha256", signingInput, publicKey, signature)
					: false;
		if (!valid) return { code: 700027, description: "Client assertion failed signature validation." };

		const now = Math.floor(Date.now() / 1000);
		if (claims.aud !== this.tokenEndpoint) return { code: 700021, description: "Client assertion audience claim does not match Realm issuer." };
		if (claims.iss !== app.clientId || claims.sub !== app.clientId) {
			return { code: 700023, description: "Client assertion issuer or subject is not the client id." };
		}
		if (typeof claims.exp !== "number" || claims.exp < now) return { code: 700024, description: "Client assertion is not within its valid time range." };
		if (typeof claims.nbf === "number" && claims.nbf > now + 300) {
			return { code: 700024, description: "Client assertion is not within its valid time range." };
		}
		if (typeof claims.jti !== "string" || this.usedJti.has(claims.jti)) {
			return { code: 700025, description: "Client assertion jti is missing or was already used." };
		}
		this.usedJti.add(claims.jti);
		return null;
	}

	private idToken(clientId: string, pending: PendingCode) {
		const now = Math.floor(Date.now() / 1000);
		const header = { typ: "JWT", alg: "RS256", kid: this.kid };
		const claims: Record<string, unknown> = {
			aud: clientId,
			iss: this.issuer,
			iat: now,
			nbf: now,
			exp: now + 3600,
			name: pending.user.name,
			oid: pending.user.oid,
			preferred_username: pending.user.preferredUsername,
			sub: base64url(crypto.createHash("sha256").update(`${pending.user.oid}:${clientId}`).digest()).slice(0, 43),
			tid: this.tenantId,
			ver: "2.0",
		};
		if (pending.user.email) claims.email = pending.user.email;
		if (pending.nonce) claims.nonce = pending.nonce;
		const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
		return `${input}.${base64url(crypto.sign("sha256", Buffer.from(input), this.signingKey))}`;
	}
}
