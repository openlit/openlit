import { readFileSync } from "fs";
import { join } from "path";
import { forgeErrorResponse, forgeErrorStatus } from "@/lib/platform/connectors/scanner/forge-response";
import { UnsupportedScannerCapabilityError } from "@/lib/platform/connectors/scanner/types";
import * as messages from "@/constants/messages/en";

/**
 * Every message a Forge request can throw, with the status it must answer.
 * When a new `throw new Error(SCANNER_...)` is added to one of the scanned
 * files, the source scan below fails until it is added here or to UNMAPPED.
 */
const MAPPED: Record<string, number> = {
	SCANNER_CONNECTOR_NO_PROJECT: 400,
	SCANNER_CONNECTOR_NOT_FOUND: 404,
	SCANNER_FORGE_CHECK_BUSY: 429,
	SCANNER_FORGE_EXTRAS_INVALID: 400,
	SCANNER_FORGE_FILE_NAME_INVALID: 400,
	SCANNER_FORGE_POLICIES_REQUIRED: 400,
	SCANNER_FORGE_POLICY_INVALID: 400,
	SCANNER_FORGE_RUN_ID_INVALID: 400,
	SCANNER_FORGE_RUN_NO_CONTENT: 400,
	SCANNER_FORGE_RUN_NOT_FOUND: 404,
	SCANNER_FORGE_RUNNING: 409,
	SCANNER_FORGE_UNSUPPORTED: 400,
	SCANNER_METADATA_CONFLICT: 409,
	SCANNER_REF_INVALID: 400,
	SCANNER_TARGET_INVALID: 400,
	SCANNER_TARGET_REQUIRED: 400,
};

/** Thrown in the scanned files, but not on a Forge path or answered 500 on purpose. */
const UNMAPPED = [
	// A connector row with a type that has no adapter: a server-side state, answered 500.
	"SCANNER_CONNECTOR_TYPE_UNKNOWN",
	// Scan-only inputs that target.ts validates; a Forge request never reaches them.
	"SCANNER_DETECTORS_INVALID",
	"SCANNER_RULES_SOURCE_INVALID",
	"SCANNER_RULES_REPO_INVALID",
];

const SCANNED = [
	"forge-check-cache.ts",
	"forge-params.ts",
	"forge-crud.ts",
	"forge-runs.ts",
	"target.ts",
	"metadata.ts",
];

const FALLBACK = "Forge failed.";

(globalThis as unknown as { Response: { json: unknown } }).Response = {
	json: (body: unknown, init?: ResponseInit) => ({
		status: init?.status ?? 200,
		json: async () => body,
	}),
};

/** The message a constant produces; function-style constants get a sample argument. */
function messageOf(name: string): string {
	const value = (messages as Record<string, unknown>)[name];
	if (typeof value === "function") return (value as (arg: string) => string)("sample");
	expect(typeof value).toBe("string");
	return value as string;
}

describe("forgeErrorStatus", () => {
	it.each(Object.entries(MAPPED))("maps %s to %i and keeps its text", async (name, status) => {
		const value = messageOf(name);
		expect(forgeErrorStatus(value)).toBe(status);
		const response = await forgeErrorResponse(new Error(value), FALLBACK);
		expect(response.status).toBe(status);
		await expect(response.json()).resolves.toEqual({ err: value });
	});

	it("maps an unsupported capability error to 400", async () => {
		const error = new UnsupportedScannerCapabilityError(
			"trustabl",
			"forge",
			messages.SCANNER_FORGE_UNSUPPORTED
		);
		// The error object (POST route) and its asaw string form (check route).
		for (const thrown of [error, String(error)]) {
			const response = await forgeErrorResponse(thrown, FALLBACK);
			expect(response.status).toBe(400);
			await expect(response.json()).resolves.toEqual({ err: messages.SCANNER_FORGE_UNSUPPORTED });
		}
		// The default message of the typed error is not echoed either.
		const bare = new UnsupportedScannerCapabilityError("other", "forge");
		for (const thrown of [bare, String(bare)]) {
			const response = await forgeErrorResponse(thrown, FALLBACK);
			expect(response.status).toBe(400);
			await expect(response.json()).resolves.toEqual({ err: messages.SCANNER_FORGE_UNSUPPORTED });
		}
	});

	it("maps the busy message to 429", async () => {
		expect(forgeErrorStatus(messages.SCANNER_FORGE_CHECK_BUSY)).toBe(429);
		// The error object and its asaw string form (check route).
		const error = new Error(messages.SCANNER_FORGE_CHECK_BUSY);
		for (const thrown of [error, String(error)]) {
			const response = await forgeErrorResponse(thrown, FALLBACK);
			expect(response.status).toBe(429);
			await expect(response.json()).resolves.toEqual({ err: messages.SCANNER_FORGE_CHECK_BUSY });
		}
	});

	it("answers 500 for an unknown message", async () => {
		expect(forgeErrorStatus("connect ECONNREFUSED")).toBe(500);
		const response = await forgeErrorResponse(new Error("connect ECONNREFUSED"), FALLBACK);
		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({ err: FALLBACK });
	});

	it.each(UNMAPPED)("answers 500 with the fallback for %s", async (name) => {
		const value = messageOf(name);
		expect(forgeErrorStatus(value)).toBe(500);
		const response = await forgeErrorResponse(new Error(value), FALLBACK);
		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toEqual({ err: FALLBACK });
	});

	it("lists every constant the Forge path files throw", () => {
		const dir = join(__dirname, "../../../../lib/platform/connectors/scanner");
		const thrown = new Set<string>();
		for (const file of SCANNED) {
			const source = readFileSync(join(dir, file), "utf8");
			const pattern = /new (?:Error|UnsupportedScannerCapabilityError)\(\s*(?:[^,()]+,\s*[^,()]+,\s*)?(SCANNER_[A-Z_]+)/g;
			let match = pattern.exec(source);
			while (match) {
				thrown.add(match[1]);
				match = pattern.exec(source);
			}
		}
		const known = new Set(Object.keys(MAPPED).concat(UNMAPPED));
		expect(Array.from(thrown).filter((name) => !known.has(name))).toEqual([]);
	});
});
