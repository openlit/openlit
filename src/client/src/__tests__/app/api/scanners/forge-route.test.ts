jest.mock("@/lib/session", () => ({
	getCurrentUser: jest.fn(),
}));
jest.mock("@/lib/platform/connectors/scanner/forge-crud", () => ({
	runScannerForge: jest.fn(),
	getScannerForgeRun: jest.fn(),
	checkScannerForgeRun: jest.fn(),
}));
jest.mock("@/utils/asaw", () =>
	jest.fn(async (promise: Promise<unknown>) => {
		try {
			return [null, await promise];
		} catch (error) {
			// Like the real asaw, which hands back the error as a string.
			return [String(error)];
		}
	})
);

import { POST } from "@/app/api/scanners/[id]/forge/route";
import { GET as GETRun } from "@/app/api/scanners/[id]/forge/[runId]/route";
import { GET as GETCheck } from "@/app/api/scanners/[id]/forge/[runId]/check/route";
import { getCurrentUser } from "@/lib/session";
import {
	checkScannerForgeRun,
	getScannerForgeRun,
	runScannerForge,
} from "@/lib/platform/connectors/scanner/forge-crud";
import { ScannerForgeRunError } from "@/lib/platform/connectors/scanner/forge-runs";
import { UnsupportedScannerCapabilityError } from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_CONNECTOR_NOT_FOUND,
	SCANNER_FORGE_CHECK_FAILED,
	SCANNER_FORGE_EXTRAS_INVALID,
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_POLICIES_REQUIRED,
	SCANNER_FORGE_POLICY_INVALID,
	SCANNER_FORGE_RUN_ID_INVALID,
	SCANNER_FORGE_RUN_NO_CONTENT,
	SCANNER_FORGE_RUN_NOT_FOUND,
	SCANNER_FORGE_RUNNING,
	SCANNER_FORGE_UNSUPPORTED,
	SCANNER_INVALID_JSON,
	SCANNER_LOAD_FAILED,
	SCANNER_UNAUTHORIZED,
} from "@/constants/messages/en";

(globalThis as unknown as { Response: { json: unknown } }).Response = {
	json: (body: unknown, init?: ResponseInit) => ({
		status: init?.status ?? 200,
		json: async () => body,
	}),
};

function makePostRequest(body: unknown) {
	return {
		text: async () => (body === "__invalid__" ? "{" : JSON.stringify(body)),
	} as any;
}

const runParams = { params: { id: "scanner:abc", runId: "forge:1" } };

beforeEach(() => {
	jest.clearAllMocks();
	(getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
});

describe("POST /api/scanners/[id]/forge", () => {
	it("requires authentication", async () => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
		const response = await POST(makePostRequest({}), { params: { id: "scanner:abc" } });
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_UNAUTHORIZED });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("rejects malformed JSON", async () => {
		const response = await POST(makePostRequest("__invalid__"), { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_INVALID_JSON });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("rejects a null body as invalid JSON", async () => {
		const response = await POST({ text: async () => "null" } as any, { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_INVALID_JSON });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("rejects an array body as invalid JSON", async () => {
		const response = await POST({ text: async () => "[1]" } as any, { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_INVALID_JSON });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("rejects a string body as invalid JSON", async () => {
		const response = await POST({ text: async () => "\"x\"" } as any, { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_INVALID_JSON });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("treats an empty body as an empty object", async () => {
		(runScannerForge as jest.Mock).mockResolvedValue({ run: { id: "forge:1" } });
		const response = await POST({ text: async () => "   " } as any, { params: { id: "scanner:abc" } });
		expect(response.status).toBe(200);
		expect(runScannerForge).toHaveBeenCalledWith("scanner:abc", expect.any(Object));
	});

	it("rejects invalid policies before running", async () => {
		const response = await POST(makePostRequest({ policies: ["--output"] }), {
			params: { id: "scanner:abc" },
		});
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_POLICY_INVALID });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("rejects extras that name a blocked flag before running", async () => {
		const response = await POST(makePostRequest({ extras: { output: "/tmp/x" } }), {
			params: { id: "scanner:abc" },
		});
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_EXTRAS_INVALID });
		expect(runScannerForge).not.toHaveBeenCalled();
	});

	it("answers 400 when the run rejects an unknown extra flag", async () => {
		(runScannerForge as jest.Mock).mockRejectedValue(new Error(SCANNER_FORGE_EXTRAS_INVALID));
		const response = await POST(makePostRequest({ extras: { bogus: true } }), {
			params: { id: "scanner:abc" },
		});
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_EXTRAS_INVALID });
	});

	it("forwards parsed forge input", async () => {
		(runScannerForge as jest.Mock).mockResolvedValue({ run: { id: "forge:1" } });
		const response = await POST(
			makePostRequest({
				target: "https://github.com/acme/agent",
				policies: "claude_sdk,mcp",
				rulesRef: "v1",
				fileName: "SKILL.md",
				sourceJobId: "job:1",
				unknown: "dropped",
			}),
			{ params: { id: "scanner:abc" } }
		);
		expect(response.status).toBe(200);
		expect(runScannerForge).toHaveBeenCalledWith("scanner:abc", {
			target: "https://github.com/acme/agent",
			policies: ["claude_sdk", "mcp"],
			rulesRef: "v1",
			fileName: "SKILL.md",
			sourceJobId: "job:1",
		});
		await expect(response.json()).resolves.toEqual({ run: { id: "forge:1" } });
	});

	it("returns the recorded failed run with the error", async () => {
		const run = { id: "forge:1", status: "failed", error: "boom" };
		(runScannerForge as jest.Mock).mockRejectedValue(new ScannerForgeRunError("boom", run as any));
		const response = await POST(makePostRequest({}), { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: "boom", run });
	});

	it("returns 400 with the crud error", async () => {
		(runScannerForge as jest.Mock).mockRejectedValue(new Error(SCANNER_FORGE_POLICIES_REQUIRED));
		const response = await POST(makePostRequest({}), { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_POLICIES_REQUIRED });
	});

	it.each([
		["a missing connector", new Error(SCANNER_CONNECTOR_NOT_FOUND), 404, SCANNER_CONNECTOR_NOT_FOUND],
		["a run already running", new Error(SCANNER_FORGE_RUNNING), 409, SCANNER_FORGE_RUNNING],
		["an unexpected failure", new Error("connect ECONNREFUSED 10.0.0.1:5432"), 500, SCANNER_FORGE_FAILED],
		["a non-error rejection", "boom", 500, SCANNER_FORGE_FAILED],
	])("answers %s as { err }", async (_name, error, status, message) => {
		(runScannerForge as jest.Mock).mockRejectedValue(error);
		const response = await POST(makePostRequest({}), { params: { id: "scanner:abc" } });
		expect(response.status).toBe(status);
		const body = await response.json();
		expect(body).toEqual({ err: message });
		expect(body).not.toHaveProperty("run");
	});

	it("answers 400 when the scanner cannot forge", async () => {
		(runScannerForge as jest.Mock).mockRejectedValue(
			new UnsupportedScannerCapabilityError("trustabl", "forge", SCANNER_FORGE_UNSUPPORTED)
		);
		const response = await POST(makePostRequest({}), { params: { id: "scanner:abc" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_UNSUPPORTED });
	});

	it("never answers with a bare string body", async () => {
		const errors = [
			new Error(SCANNER_CONNECTOR_NOT_FOUND),
			new Error(SCANNER_FORGE_RUNNING),
			new Error(SCANNER_FORGE_POLICIES_REQUIRED),
			new Error("unexpected"),
			new ScannerForgeRunError("boom", { id: "forge:1" } as any),
		];
		for (const error of errors) {
			(runScannerForge as jest.Mock).mockRejectedValueOnce(error);
			const response = await POST(makePostRequest({}), { params: { id: "scanner:abc" } });
			const body = await response.json();
			expect(response.status).toBeGreaterThanOrEqual(400);
			expect(typeof body).toBe("object");
			expect(typeof body.err).toBe("string");
		}
	});
});

describe("GET /api/scanners/[id]/forge/[runId]", () => {
	it("requires authentication", async () => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
		const response = await GETRun({} as any, runParams);
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_UNAUTHORIZED });
	});

	it("rejects invalid run ids", async () => {
		const response = await GETRun({} as any, { params: { id: "scanner:abc", runId: "../x" } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_RUN_ID_INVALID });
		expect(getScannerForgeRun).not.toHaveBeenCalled();
	});

	it.each([
		["a missing run", new Error(SCANNER_FORGE_RUN_NOT_FOUND), 404, SCANNER_FORGE_RUN_NOT_FOUND],
		["a missing connector", new Error(SCANNER_CONNECTOR_NOT_FOUND), 404, SCANNER_CONNECTOR_NOT_FOUND],
		["an unexpected failure", new Error("connect ECONNREFUSED"), 500, SCANNER_LOAD_FAILED],
	])("answers %s as { err }", async (_name, error, status, message) => {
		(getScannerForgeRun as jest.Mock).mockRejectedValue(error);
		const response = await GETRun({} as any, runParams);
		expect(response.status).toBe(status);
		await expect(response.json()).resolves.toEqual({ err: message });
	});

	it("returns the run with content", async () => {
		(getScannerForgeRun as jest.Mock).mockResolvedValue({ id: "forge:1", content: "# skill" });
		const response = await GETRun({} as any, runParams);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ run: { id: "forge:1", content: "# skill" } });
		expect(getScannerForgeRun).toHaveBeenCalledWith("scanner:abc", "forge:1");
	});
});

describe("GET /api/scanners/[id]/forge/[runId]/check", () => {
	it("requires authentication", async () => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
		const response = await GETCheck({} as any, runParams);
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_UNAUTHORIZED });
	});

	it("rejects invalid run ids", async () => {
		const response = await GETCheck({} as any, { params: { id: "scanner:abc", runId: "job:1" } });
		expect(response.status).toBe(400);
		expect(checkScannerForgeRun).not.toHaveBeenCalled();
	});

	it.each([
		["a missing run", new Error(SCANNER_FORGE_RUN_NOT_FOUND), 404, SCANNER_FORGE_RUN_NOT_FOUND],
		["a run without a skill", new Error(SCANNER_FORGE_RUN_NO_CONTENT), 400, SCANNER_FORGE_RUN_NO_CONTENT],
		["an unexpected failure", new Error("spawn ENOENT"), 500, SCANNER_FORGE_CHECK_FAILED],
	])("answers %s as { err }", async (_name, error, status, message) => {
		(checkScannerForgeRun as jest.Mock).mockRejectedValue(error);
		const response = await GETCheck({} as any, runParams);
		expect(response.status).toBe(status);
		await expect(response.json()).resolves.toEqual({ err: message });
	});

	it("answers 400 when the scanner cannot forge", async () => {
		(checkScannerForgeRun as jest.Mock).mockRejectedValue(
			new UnsupportedScannerCapabilityError("trustabl", "forge", SCANNER_FORGE_UNSUPPORTED)
		);
		const response = await GETCheck({} as any, runParams);
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_FORGE_UNSUPPORTED });
	});

	it("returns the check result", async () => {
		(checkScannerForgeRun as jest.Mock).mockResolvedValue({ status: "stale", message: "outdated" });
		const response = await GETCheck({} as any, runParams);
		await expect(response.json()).resolves.toEqual({ check: { status: "stale", message: "outdated" } });
	});
});
