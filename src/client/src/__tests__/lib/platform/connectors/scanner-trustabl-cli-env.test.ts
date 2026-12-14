import { buildTrustablCliEnv } from "@/lib/platform/connectors/scanner/trustabl/cli-env";

describe("buildTrustablCliEnv", () => {
	const saved = { ...process.env };

	beforeEach(() => {
		process.env = {
			NODE_ENV: "test",
			PATH: "/usr/bin",
			HOME: "/home/server",
			HTTPS_PROXY: "http://proxy:3128",
			NEXTAUTH_SECRET: "nextauth-secret-value",
			SQLITE_DATABASE_URL: "file:/data/openlit.db",
			CRON_JOB_SECRET: "cron-secret-value",
			GOOGLE_CLIENT_SECRET: "google-secret-value",
			OPENAI_API_KEY: "sk-server-key",
		};
	});

	afterAll(() => {
		process.env = saved;
	});

	it("passes only the allowlist and turns telemetry off", () => {
		const env = buildTrustablCliEnv();
		expect(env).toEqual({
			PATH: "/usr/bin",
			HOME: "/home/server",
			HTTPS_PROXY: "http://proxy:3128",
			NO_COLOR: "1",
			TRUSTABL_TELEMETRY: "disabled",
		});
	});

	it("never passes server secrets", () => {
		const env = buildTrustablCliEnv({ extra: { TRUSTABL_LLM_MODEL: "m" } });
		expect(env.NEXTAUTH_SECRET).toBeUndefined();
		expect(env.SQLITE_DATABASE_URL).toBeUndefined();
		expect(env.CRON_JOB_SECRET).toBeUndefined();
		expect(env.GOOGLE_CLIENT_SECRET).toBeUndefined();
		expect(env.OPENAI_API_KEY).toBeUndefined();
	});

	it("uses the given home and keeps only non-empty extras", () => {
		const env = buildTrustablCliEnv({ home: "/tmp/run", extra: { OPENAI_API_KEY: "sk-user", EMPTY: "" } });
		expect(env.HOME).toBe("/tmp/run");
		expect(env.OPENAI_API_KEY).toBe("sk-user");
		expect(env).not.toHaveProperty("EMPTY");
	});
});
