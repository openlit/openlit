/**
 * @jest-environment node
 */
jest.mock("@/lib/session", () => ({
	getCurrentUser: jest.fn(),
}));
jest.mock("@/lib/platform/connectors/scanner/enrich-crud", () => ({
	cancelScannerEnrich: jest.fn(),
	discardScannerEnrich: jest.fn(),
	getScannerEnrichRun: jest.fn(),
	latestScannerEnrichRun: jest.fn(),
	listScannerEnrichProvidersFor: jest.fn(),
	startScannerEnrich: jest.fn(),
}));
jest.mock("@/lib/access/scanner-route", () => ({
	withScannerAccess: jest.fn((_action: string, handler: unknown) => handler),
	withScannerAudit: (handler: unknown) => handler,
}));
import { GET, POST } from "@/app/api/scanners/[id]/enrich/route";
import { GET as GETProviders } from "@/app/api/scanners/[id]/enrich/providers/route";
import { DELETE, GET as GETRun } from "@/app/api/scanners/[id]/enrich/[runId]/route";
import { POST as POSTCancel } from "@/app/api/scanners/[id]/enrich/[runId]/cancel/route";
import { getCurrentUser } from "@/lib/session";
import { withScannerAccess } from "@/lib/access/scanner-route";
import {
	cancelScannerEnrich,
	discardScannerEnrich,
	getScannerEnrichRun,
	latestScannerEnrichRun,
	listScannerEnrichProvidersFor,
	startScannerEnrich,
} from "@/lib/platform/connectors/scanner/enrich-crud";
import {
	SCANNER_ENRICH_BODY_INVALID,
	SCANNER_ENRICH_BODY_TOO_LARGE,
	SCANNER_ENRICH_FINDING_INVALID,
	SCANNER_ENRICH_PROVIDER_INVALID,
	SCANNER_ENRICH_PROVIDER_NOT_OFFERED,
	SCANNER_ENRICH_RUN_ID_INVALID,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_ENRICH_RUNNING,
	SCANNER_ENRICH_SECRET_UNSUPPORTED,
	SCANNER_INVALID_JSON,
	SCANNER_JOB_ID_INVALID,
	SCANNER_UNAUTHORIZED,
} from "@/constants/messages/en";

(globalThis as unknown as { Response: { json: unknown } }).Response = {
	json: (body: unknown, init?: ResponseInit) => ({
		status: init?.status ?? 200,
		json: async () => body,
	}),
};

const ID = "scanner:abc";
const JOB_ID = "job:abee6854-450a-445d-98a9-8ed0076c05b7";
const RUN_ID = "enrich:5b0c1e9e-7d1f-4a43-9a51-0d8f0c1b2e3a";
const run = { id: RUN_ID, status: "running", jobId: JOB_ID, alertNumber: 2 };

function makeGetRequest(query = "") {
	return { url: `http://localhost/api/scanners/${ID}/enrich${query}` } as Request;
}

/** A POST request whose body streams in `chunkSize` pieces; `pulled()` counts how many were read. */
function makeStreamRequest(bytes: Buffer, headers: Record<string, string> = {}, chunkSize = 1024) {
	let offset = 0;
	let pulled = 0;
	let cancelled = false;
	const request = {
		headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
		body: bytes.length
			? new ReadableStream<Uint8Array>({
					pull(controller) {
						if (offset >= bytes.length) return controller.close();
						pulled += 1;
						controller.enqueue(new Uint8Array(bytes.subarray(offset, offset + chunkSize)));
						offset += chunkSize;
					},
					cancel() {
						cancelled = true;
					},
				})
			: null,
	};
	return Object.assign(request, { pulled: () => pulled, cancelled: () => cancelled }) as any;
}

function makeRawPostRequest(text: string, headers: Record<string, string> = {}) {
	return makeStreamRequest(Buffer.from(text), headers);
}

function makePostRequest(body: unknown) {
	return makeRawPostRequest(body === "__invalid__" ? "{" : JSON.stringify(body));
}

beforeEach(() => {
	jest.clearAllMocks();
	(getCurrentUser as jest.Mock).mockResolvedValue({ id: "user-1" });
});

// Recorded at import time, before mocks are cleared between tests.
const accessCalls = [...(withScannerAccess as jest.Mock).mock.calls];

describe("access actions", () => {
	function actionFor(handler: unknown) {
		return accessCalls.find(([, wrapped]) => wrapped === handler)?.[0];
	}

	it("uses the shared scanner actions: read for reads, scan for runs", () => {
		expect(actionFor(GET)).toBe("read");
		expect(actionFor(GETProviders)).toBe("read");
		expect(actionFor(GETRun)).toBe("read");
		expect(actionFor(POST)).toBe("scan");
		expect(actionFor(POSTCancel)).toBe("scan");
		expect(actionFor(DELETE)).toBe("scan");
	});
});

describe("authentication", () => {
	beforeEach(() => {
		(getCurrentUser as jest.Mock).mockResolvedValue(null);
	});

	it("401 body uses the messages constant", async () => {
		const response = await POSTCancel(makePostRequest({}), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toBe(SCANNER_UNAUTHORIZED);
	});

	it.each([
		["GET latest", () => GET(makeGetRequest(`?jobId=${JOB_ID}&alertNumber=2`), { params: { id: ID } })],
		["POST start", () => POST(makePostRequest({}), { params: { id: ID } })],
		["GET providers", () => GETProviders(makeGetRequest(), { params: { id: ID } })],
		["GET run", () => GETRun(makeGetRequest(), { params: { id: ID, runId: RUN_ID } })],
		["DELETE run", () => DELETE(makeGetRequest(), { params: { id: ID, runId: RUN_ID } })],
		["POST cancel", () => POSTCancel(makePostRequest({}), { params: { id: ID, runId: RUN_ID } })],
	])("%s requires a session", async (_name, call) => {
		const response = await call();
		expect(response.status).toBe(401);
	});

	afterEach(() => {
		expect(startScannerEnrich).not.toHaveBeenCalled();
		expect(getScannerEnrichRun).not.toHaveBeenCalled();
		expect(latestScannerEnrichRun).not.toHaveBeenCalled();
		expect(listScannerEnrichProvidersFor).not.toHaveBeenCalled();
		expect(cancelScannerEnrich).not.toHaveBeenCalled();
		expect(discardScannerEnrich).not.toHaveBeenCalled();
	});
});

describe("POST /api/scanners/[id]/enrich", () => {
	it("rejects malformed JSON", async () => {
		const response = await POST(makePostRequest("__invalid__"), { params: { id: ID } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_INVALID_JSON });
		expect(startScannerEnrich).not.toHaveBeenCalled();
	});

	it.each([
		["null", "null"],
		["an array", "[]"],
		["a string", '"text"'],
		["a number", "1"],
	])("rejects %s body with 400", async (_name, text) => {
		const response = await POST(makeRawPostRequest(text), { params: { id: ID } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_BODY_INVALID });
		expect(startScannerEnrich).not.toHaveBeenCalled();
	});

	it("rejects a body over 16 KiB with 413", async () => {
		const text = JSON.stringify({ jobId: JOB_ID, pad: "x".repeat(16 * 1024) });
		const response = await POST(makeRawPostRequest(text), { params: { id: ID } });
		expect(response.status).toBe(413);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_BODY_TOO_LARGE });
		expect(startScannerEnrich).not.toHaveBeenCalled();
	});

	describe("body size boundary", () => {
		const LIMIT = 16 * 1024;
		const bodyOfSize = (size: number) => {
			const base = JSON.stringify({ jobId: JOB_ID, alertNumber: 2, provider: "anthropic", pad: "" });
			return base.replace('"pad":""', `"pad":"${"x".repeat(size - base.length)}"`);
		};

		it.each([
			["without content-length", {}],
			["with content-length", { "content-length": String(LIMIT) }],
		])("accepts exactly 16384 bytes %s", async (_name, headers) => {
			(startScannerEnrich as jest.Mock).mockResolvedValue(run);
			const text = bodyOfSize(LIMIT);
			expect(Buffer.byteLength(text)).toBe(LIMIT);
			const response = await POST(makeRawPostRequest(text, headers), { params: { id: ID } });
			expect(response.status).toBe(200);
			expect(startScannerEnrich).toHaveBeenCalledTimes(1);
		});

		it.each([
			["without content-length", {}],
			["with content-length", { "content-length": String(LIMIT + 1) }],
			["with a content-length that understates the body", { "content-length": "10" }],
		])("rejects 16385 bytes %s with 413", async (_name, headers) => {
			const text = bodyOfSize(LIMIT + 1);
			expect(Buffer.byteLength(text)).toBe(LIMIT + 1);
			const response = await POST(makeRawPostRequest(text, headers), { params: { id: ID } });
			expect(response.status).toBe(413);
			await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_BODY_TOO_LARGE });
			expect(startScannerEnrich).not.toHaveBeenCalled();
		});

		it("refuses a large content-length without reading the body", async () => {
			const request = makeStreamRequest(Buffer.from("{}"), { "content-length": String(LIMIT + 1) });
			const response = await POST(request, { params: { id: ID } });
			expect(response.status).toBe(413);
			// The stream's own first prefetch is the only pull; the route never reads from it.
			expect(request.pulled()).toBeLessThanOrEqual(1);
			expect(request.cancelled()).toBe(true);
		});

		it("stops reading a chunked body shortly after the cap", async () => {
			const request = makeStreamRequest(Buffer.alloc(64 * 1024 * 1024, 120), {}, 4096);
			const response = await POST(request, { params: { id: ID } });
			expect(response.status).toBe(413);
			expect(request.pulled()).toBeLessThanOrEqual(LIMIT / 4096 + 2);
			expect(request.cancelled()).toBe(true);
		});

		it("treats an empty body as no parameters", async () => {
			const response = await POST(makeRawPostRequest(""), { params: { id: ID } });
			expect(response.status).toBe(400);
			await expect(response.json()).resolves.toBe(SCANNER_JOB_ID_INVALID);
			expect(startScannerEnrich).not.toHaveBeenCalled();
		});
	});

	it("counts bytes, not characters, against the cap", async () => {
		const text = JSON.stringify({ pad: "é".repeat(9 * 1024) });
		const response = await POST(makeRawPostRequest(text), { params: { id: ID } });
		expect(response.status).toBe(413);
	});

	it.each([
		[{ jobId: "../etc", alertNumber: 2, provider: "anthropic" }, SCANNER_JOB_ID_INVALID],
		[{ jobId: JOB_ID, alertNumber: "2", provider: "anthropic" }, SCANNER_ENRICH_FINDING_INVALID],
		[{ jobId: JOB_ID, alertNumber: 2, provider: "cohere" }, SCANNER_ENRICH_PROVIDER_INVALID],
	])("rejects invalid input %p", async (body, message) => {
		const response = await POST(makePostRequest(body), { params: { id: ID } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toBe(message);
		expect(startScannerEnrich).not.toHaveBeenCalled();
	});

	it("starts a run with the parsed input", async () => {
		(startScannerEnrich as jest.Mock).mockResolvedValue(run);
		const response = await POST(
			makePostRequest({ jobId: JOB_ID, alertNumber: 2, provider: "anthropic", attempts: 2, recheck: false }),
			{ params: { id: ID } }
		);
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ run });
		expect(startScannerEnrich).toHaveBeenCalledWith(ID, {
			jobId: JOB_ID,
			alertNumber: 2,
			provider: "anthropic",
			model: undefined,
			attempts: 2,
			recheck: false,
			baseRef: undefined,
		});
	});

	it("returns crud errors as 400", async () => {
		(startScannerEnrich as jest.Mock).mockRejectedValue(new Error(SCANNER_ENRICH_RUNNING));
		const response = await POST(
			makePostRequest({ jobId: JOB_ID, alertNumber: 2, provider: "anthropic" }),
			{ params: { id: ID } }
		);
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toBe(SCANNER_ENRICH_RUNNING);
	});

	it("returns 400 for a provider the connector does not offer", async () => {
		(startScannerEnrich as jest.Mock).mockRejectedValue(new Error(SCANNER_ENRICH_PROVIDER_NOT_OFFERED));
		const response = await POST(
			makePostRequest({ jobId: JOB_ID, alertNumber: 2, provider: "google" }),
			{ params: { id: ID } }
		);
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toBe(SCANNER_ENRICH_PROVIDER_NOT_OFFERED);
	});

	it("returns 400 when Enrich is refused for a secret finding", async () => {
		(startScannerEnrich as jest.Mock).mockRejectedValue(new Error(SCANNER_ENRICH_SECRET_UNSUPPORTED));
		const response = await POST(
			makePostRequest({ jobId: JOB_ID, alertNumber: 2, provider: "anthropic" }),
			{ params: { id: ID } }
		);
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toBe(SCANNER_ENRICH_SECRET_UNSUPPORTED);
	});
});

describe("GET /api/scanners/[id]/enrich", () => {
	it.each([
		["?alertNumber=2", SCANNER_JOB_ID_INVALID],
		[`?jobId=${JOB_ID}&alertNumber=0`, SCANNER_ENRICH_FINDING_INVALID],
		[`?jobId=${JOB_ID}&alertNumber=abc`, SCANNER_ENRICH_FINDING_INVALID],
	])("rejects %s", async (query, message) => {
		const response = await GET(makeGetRequest(query), { params: { id: ID } });
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: message });
		expect(latestScannerEnrichRun).not.toHaveBeenCalled();
	});

	it("returns the latest run for a finding", async () => {
		(latestScannerEnrichRun as jest.Mock).mockResolvedValue(run);
		const response = await GET(makeGetRequest(`?jobId=${JOB_ID}&alertNumber=2`), { params: { id: ID } });
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ run });
		expect(latestScannerEnrichRun).toHaveBeenCalledWith(ID, JOB_ID, 2);
	});

	it("returns null when the finding has no run", async () => {
		(latestScannerEnrichRun as jest.Mock).mockResolvedValue(null);
		const response = await GET(makeGetRequest(`?jobId=${JOB_ID}&alertNumber=2`), { params: { id: ID } });
		await expect(response.json()).resolves.toEqual({ run: null });
	});
});

describe("GET /api/scanners/[id]/enrich/providers", () => {
	it("returns providers", async () => {
		const providers = [{ id: "anthropic", label: "Anthropic", envKey: "ANTHROPIC_API_KEY", hasKey: true, models: [] }];
		(listScannerEnrichProvidersFor as jest.Mock).mockResolvedValue(providers);
		const response = await GETProviders(makeGetRequest(), { params: { id: ID } });
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ providers });
		expect(listScannerEnrichProvidersFor).toHaveBeenCalledWith(ID);
	});
});

describe("/api/scanners/[id]/enrich/[runId]", () => {
	it.each([
		["GET", () => GETRun(makeGetRequest(), { params: { id: ID, runId: "../x" } })],
		["DELETE", () => DELETE(makeGetRequest(), { params: { id: ID, runId: "job:1" } })],
		["cancel", () => POSTCancel(makePostRequest({}), { params: { id: ID, runId: "enrich:" } })],
	])("%s rejects an invalid run id", async (_name, call) => {
		const response = await call();
		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_RUN_ID_INVALID });
		expect(getScannerEnrichRun).not.toHaveBeenCalled();
		expect(discardScannerEnrich).not.toHaveBeenCalled();
		expect(cancelScannerEnrich).not.toHaveBeenCalled();
	});

	it("returns a run", async () => {
		(getScannerEnrichRun as jest.Mock).mockResolvedValue(run);
		const response = await GETRun(makeGetRequest(), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ run });
		expect(getScannerEnrichRun).toHaveBeenCalledWith(ID, RUN_ID);
	});

	it("returns 404 when the run does not exist", async () => {
		(getScannerEnrichRun as jest.Mock).mockRejectedValue(new Error(SCANNER_ENRICH_RUN_NOT_FOUND));
		const response = await GETRun(makeGetRequest(), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(404);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_RUN_NOT_FOUND });
	});

	it("returns 400 for any other progress check failure", async () => {
		(getScannerEnrichRun as jest.Mock).mockRejectedValue(new Error("database is locked"));
		const response = await GETRun(makeGetRequest(), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(400);
	});

	it("discards a run", async () => {
		(discardScannerEnrich as jest.Mock).mockResolvedValue({ ok: true });
		const response = await DELETE(makeGetRequest(), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ ok: true });
		expect(discardScannerEnrich).toHaveBeenCalledWith(ID, RUN_ID);
	});

	it("cancels a run", async () => {
		(cancelScannerEnrich as jest.Mock).mockResolvedValue({ ...run, status: "cancelled" });
		const response = await POSTCancel(makePostRequest({}), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ run: { ...run, status: "cancelled" } });
		expect(cancelScannerEnrich).toHaveBeenCalledWith(ID, RUN_ID);
	});

	it("returns 404 when cancelling a run that does not exist", async () => {
		(cancelScannerEnrich as jest.Mock).mockRejectedValue(new Error(SCANNER_ENRICH_RUN_NOT_FOUND));
		const response = await POSTCancel(makePostRequest({}), { params: { id: ID, runId: RUN_ID } });
		expect(response.status).toBe(404);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_RUN_NOT_FOUND });
	});
});

describe("unknown run ids", () => {
	// The real crud layer throws an Error; the real asaw turns it into a string.
	beforeEach(() => {
		const notFound = () => Promise.reject(new Error(SCANNER_ENRICH_RUN_NOT_FOUND));
		(getScannerEnrichRun as jest.Mock).mockImplementation(notFound);
		(discardScannerEnrich as jest.Mock).mockImplementation(notFound);
		(cancelScannerEnrich as jest.Mock).mockImplementation(notFound);
	});

	it.each([
		["GET", () => GETRun(makeGetRequest(), { params: { id: ID, runId: RUN_ID } })],
		["DELETE", () => DELETE(makeGetRequest(), { params: { id: ID, runId: RUN_ID } })],
		["cancel", () => POSTCancel(makePostRequest({}), { params: { id: ID, runId: RUN_ID } })],
	])("%s returns 404 for an unknown run id", async (_name, call) => {
		const response = await call();
		expect(response.status).toBe(404);
		await expect(response.json()).resolves.toEqual({ err: SCANNER_ENRICH_RUN_NOT_FOUND });
	});
});
