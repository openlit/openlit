import { act, renderHook } from "@testing-library/react";
import { useScannerEnrich } from "@/components/(playground)/scanner/use-scanner-enrich";
import type { ScannerEnrichRun } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_ENRICH_RUN_NOT_FOUND } from "@/constants/messages/en";

const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({
	toast: {
		success: (...args: unknown[]) => mockToast.success(...args),
		error: (...args: unknown[]) => mockToast.error(...args),
	},
}));
jest.mock("@/utils/api", () => ({
	getRequestHeaders: (headers?: Record<string, string>) => ({ ...(headers || {}) }),
}));

const BASE = "/api/scanners/scanner%3A1/enrich";
const RUN_URL = `${BASE}/enrich%3Aabc`;

function run(overrides: Partial<ScannerEnrichRun> = {}): ScannerEnrichRun {
	return {
		id: "enrich:abc",
		status: "running",
		jobId: "job:1",
		alertNumber: 2,
		findingKey: "k",
		ruleId: "CSDK-101",
		target: "https://github.com/acme/agents",
		provider: "anthropic",
		attempts: 1,
		attempt: 1,
		recheck: true,
		steps: [],
		startedAt: new Date().toISOString(),
		...overrides,
	};
}

type Reply = { status: number; body: unknown } | "network";
const ok = (body: unknown): Reply => ({ status: 200, body });
const fail = (status: number, body: unknown = "failed"): Reply => ({ status, body });

let replies: Record<string, Reply[] | ((n: number) => Reply)>;
let calls: { url: string; at: number }[];

function installFetch() {
	const counts: Record<string, number> = {};
	global.fetch = jest.fn(async (input: RequestInfo | URL) => {
		const url = String(input);
		const key = url.split("?")[0];
		calls.push({ url: key, at: Date.now() });
		const n = (counts[key] = (counts[key] || 0) + 1);
		const source = replies[key];
		const reply = typeof source === "function" ? source(n) : source?.[Math.min(n, source.length) - 1];
		if (!reply) return { ok: false, status: 404, json: async () => "not found" };
		if (reply === "network") throw new TypeError("Failed to fetch");
		return { ok: reply.status < 400, status: reply.status, json: async () => reply.body };
	}) as unknown as typeof fetch;
}

function renderEnrich() {
	return renderHook(() => useScannerEnrich({ connectorId: "scanner:1", jobId: "job:1", alertNumber: 2 }));
}

/** Advances in small steps, committing renders between them so effects schedule the next timer. */
async function advance(ms: number) {
	const step = 250;
	for (let elapsed = 0; elapsed < Math.max(ms, 1); elapsed += step) {
		await act(async () => {
			await jest.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
		});
	}
}

beforeEach(() => {
	jest.clearAllMocks();
	jest.useFakeTimers();
	calls = [];
	replies = { [BASE]: [ok({ run: run() })] };
	installFetch();
});

afterEach(() => {
	jest.useRealTimers();
});

describe("useScannerEnrich polling", () => {
	it("keeps polling after a 401", async () => {
		replies[RUN_URL] = [ok({ run: run() }), fail(401, "Unauthorized"), ok({ run: run({ status: "succeeded" }) })];
		const { result } = renderEnrich();
		await advance(0);
		expect(result.current.run?.status).toBe("running");

		const seen: Array<string | undefined | null> = [];
		for (let i = 0; i < 8; i += 1) {
			await advance(1000);
			seen.push(result.current.run ? result.current.run.status : null);
		}
		expect(seen).not.toContain(null);
		expect(result.current.run?.status).toBe("succeeded");
		expect(mockToast.error).not.toHaveBeenCalled();
	});

	it("drops the run only on 404", async () => {
		replies[RUN_URL] = [ok({ run: run() }), fail(404, { err: SCANNER_ENRICH_RUN_NOT_FOUND })];
		const { result } = renderEnrich();
		await advance(0);
		expect(result.current.run?.status).toBe("running");
		await advance(1000);
		expect(result.current.run?.status).toBe("running");
		await advance(1000);
		expect(result.current.run).toBeNull();
		expect(mockToast.error).toHaveBeenCalledTimes(1);
		expect(mockToast.error).toHaveBeenCalledWith(SCANNER_ENRICH_RUN_NOT_FOUND);
		await advance(60_000);
		expect(calls.filter((call) => call.url === RUN_URL)).toHaveLength(2);
	});

	it("backs off up to 15 seconds between failed polls", async () => {
		replies[RUN_URL] = () => fail(500);
		renderEnrich();
		await advance(0);
		await advance(60_000);
		// The first gap is the normal wait after the latest run loads.
		const times = calls.map((call) => call.at);
		const gaps = times.slice(1, 7).map((at, i) => at - times[i]);
		expect(gaps).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
	});

	it("waits one second before the first progress check, then backs off from there", async () => {
		replies[RUN_URL] = () => fail(500);
		renderEnrich();
		await advance(0);
		const loadedAt = calls[0].at;
		await advance(60_000);
		const polls = calls.filter((call) => call.url === RUN_URL).map((call) => call.at);
		expect(polls[0] - loadedAt).toBe(1000);
	});

	it("goes back to one second after a successful check", async () => {
		replies[RUN_URL] = (n) => (n === 1 || n === 2 ? fail(500) : ok({ run: run() }));
		renderEnrich();
		await advance(0);
		await advance(20_000);
		const polls = calls.filter((call) => call.url === RUN_URL).map((call) => call.at);
		expect(polls.slice(1, 4).map((at, i) => at - polls[i])).toEqual([2000, 4000, 1000]);
	});

	it("starts again at one second when the selection changes and comes back", async () => {
		replies[RUN_URL] = () => fail(500);
		const { rerender } = renderHook(
			({ alertNumber }) => useScannerEnrich({ connectorId: "scanner:1", jobId: "job:1", alertNumber }),
			{ initialProps: { alertNumber: 2 } }
		);
		await advance(0);
		await advance(40_000); // failures have pushed the wait up to 15s
		rerender({ alertNumber: 3 });
		await advance(0);
		rerender({ alertNumber: 2 });
		await advance(0);
		await advance(1500);
		const loadedAt = calls.filter((call) => call.url === BASE).at(-1)!.at;
		const next = calls.find((call) => call.url === RUN_URL && call.at > loadedAt)!;
		expect(next.at - loadedAt).toBe(1000);
	});

	it("stops polling when it unmounts", async () => {
		replies[RUN_URL] = () => fail(500);
		const { unmount } = renderEnrich();
		await advance(0);
		await advance(1000);
		unmount();
		const before = calls.length;
		await advance(60_000);
		expect(calls).toHaveLength(before);
	});
});

describe("useScannerEnrich cancel", () => {
	it("drops a run the server no longer has, with one toast", async () => {
		replies[RUN_URL] = [ok({ run: run() })];
		replies[`${RUN_URL}/cancel`] = [fail(404, { err: SCANNER_ENRICH_RUN_NOT_FOUND })];
		const { result } = renderEnrich();
		await advance(0);
		expect(result.current.run?.status).toBe("running");
		await act(async () => {
			await result.current.cancel();
		});
		expect(result.current.run).toBeNull();
		await advance(60_000);
		expect(mockToast.error).toHaveBeenCalledTimes(1);
		expect(mockToast.error).toHaveBeenCalledWith(SCANNER_ENRICH_RUN_NOT_FOUND);
		expect(calls.filter((call) => call.url === RUN_URL)).toHaveLength(0);
	});

	it("keeps the run when cancel fails for another reason", async () => {
		replies[`${RUN_URL}/cancel`] = [fail(500, { err: "boom" })];
		const { result } = renderEnrich();
		await advance(0);
		await act(async () => {
			await result.current.cancel();
		});
		expect(result.current.run?.status).toBe("running");
		expect(mockToast.error).toHaveBeenCalledWith("boom");
	});
});

describe("useScannerEnrich discard", () => {
	it("drops a run the server no longer has, without an error toast", async () => {
		replies[BASE] = [ok({ run: run({ status: "failed" }) })];
		replies[RUN_URL] = [fail(404, { err: SCANNER_ENRICH_RUN_NOT_FOUND })];
		const { result } = renderEnrich();
		await advance(0);
		expect(result.current.run?.status).toBe("failed");
		await act(async () => {
			await result.current.discard();
		});
		expect(result.current.run).toBeNull();
		expect(mockToast.error).not.toHaveBeenCalled();
	});

	it("keeps the run and toasts when discard fails for another reason", async () => {
		replies[BASE] = [ok({ run: run({ status: "failed" }) })];
		replies[RUN_URL] = [fail(500, { err: "boom" })];
		const { result } = renderEnrich();
		await advance(0);
		await act(async () => {
			await result.current.discard();
		});
		expect(result.current.run?.status).toBe("failed");
		expect(mockToast.error).toHaveBeenCalledWith("boom");
	});
});

describe("useScannerEnrich loaded", () => {
	it("reports a load failure after three failed attempts and clears it on success", async () => {
		replies[BASE] = [fail(500), fail(500), fail(500), ok({ run: null })];
		const { result } = renderEnrich();
		await advance(0);
		expect(result.current.loadFailed).toBe(false);
		await advance(2000);
		expect(result.current.loadFailed).toBe(false);
		await advance(4000);
		expect(calls.filter((call) => call.url === BASE)).toHaveLength(3);
		expect(result.current.loadFailed).toBe(true);
		expect(result.current.loaded).toBe(false);
		await advance(8000);
		expect(result.current.loaded).toBe(true);
		expect(result.current.loadFailed).toBe(false);
	});

	it("reports loaded only after the latest run loads", async () => {
		replies[BASE] = [fail(500), ok({ run: null })];
		const { result } = renderEnrich();
		expect(result.current.loaded).toBe(false);
		await advance(0);
		expect(calls.filter((call) => call.url === BASE)).toHaveLength(1);
		expect(result.current.loaded).toBe(false);
		await advance(2000);
		expect(calls.filter((call) => call.url === BASE)).toHaveLength(2);
		expect(result.current.loaded).toBe(true);
		expect(result.current.run).toBeNull();
	});

	it("is not loaded again while another finding loads", async () => {
		const { result, rerender } = renderHook(
			({ alertNumber }) => useScannerEnrich({ connectorId: "scanner:1", jobId: "job:1", alertNumber }),
			{ initialProps: { alertNumber: 2 } }
		);
		await advance(0);
		expect(result.current.loaded).toBe(true);
		rerender({ alertNumber: 3 });
		expect(result.current.loaded).toBe(false);
		await advance(0);
		expect(result.current.loaded).toBe(true);
	});
});
