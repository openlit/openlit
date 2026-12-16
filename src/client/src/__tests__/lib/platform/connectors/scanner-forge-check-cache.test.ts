import {
	__resetForgeCheckCacheForTests,
	cachedForgeCheck,
	FORGE_CHECK_FRESH_MS,
	FORGE_CHECK_MAX_CONCURRENT,
} from "@/lib/platform/connectors/scanner/forge-check-cache";
import type { ScannerForgeCheck } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_FORGE_CHECK_BUSY } from "@/constants/messages/en";

function result(status: ScannerForgeCheck["status"], message = status): ScannerForgeCheck {
	return { status, message, checkedAt: "2026-12-13T00:00:00.000Z" };
}

/** A check whose promise settles only when the test says so. */
function controllable() {
	let resolve!: (value: ScannerForgeCheck) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<ScannerForgeCheck>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	const run = jest.fn(() => promise);
	return { run, resolve, reject };
}

beforeEach(() => {
	jest.useFakeTimers();
	__resetForgeCheckCacheForTests();
});

afterEach(() => {
	jest.useRealTimers();
});

describe("cachedForgeCheck", () => {
	it("uses the agreed limits", () => {
		expect(FORGE_CHECK_FRESH_MS).toBe(10 * 60 * 1000);
		expect(FORGE_CHECK_MAX_CONCURRENT).toBe(2);
	});

	it("serves a fresh result without running the check again", async () => {
		const run = jest.fn(async () => result("current"));
		await expect(cachedForgeCheck("a", run)).resolves.toEqual(result("current"));
		jest.advanceTimersByTime(FORGE_CHECK_FRESH_MS - 1);
		await expect(cachedForgeCheck("a", run)).resolves.toEqual(result("current"));
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("caches a stale result too", async () => {
		const run = jest.fn(async () => result("stale"));
		await cachedForgeCheck("a", run);
		await expect(cachedForgeCheck("a", run)).resolves.toEqual(result("stale"));
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("keeps keys apart", async () => {
		const run = jest.fn(async () => result("current"));
		await cachedForgeCheck("a", run);
		await cachedForgeCheck("b", run);
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("runs again after 10 minutes", async () => {
		const run = jest
			.fn<Promise<ScannerForgeCheck>, []>()
			.mockResolvedValueOnce(result("current"))
			.mockResolvedValueOnce(result("stale"));
		await cachedForgeCheck("a", run);
		jest.advanceTimersByTime(FORGE_CHECK_FRESH_MS);
		await expect(cachedForgeCheck("a", run)).resolves.toEqual(result("stale"));
		expect(run).toHaveBeenCalledTimes(2);
	});

	it("shares one in-flight check for the same key", async () => {
		const check = controllable();
		const first = cachedForgeCheck("a", check.run);
		const second = cachedForgeCheck("a", check.run);
		check.resolve(result("current"));
		await expect(first).resolves.toEqual(result("current"));
		await expect(second).resolves.toEqual(result("current"));
		expect(check.run).toHaveBeenCalledTimes(1);
	});

	it("shares an in-flight check even when the cap is full", async () => {
		const a = controllable();
		const b = controllable();
		const first = cachedForgeCheck("a", a.run);
		const other = cachedForgeCheck("b", b.run);
		// Both slots are taken; a request for a running key still joins it.
		const joined = cachedForgeCheck("a", a.run);
		a.resolve(result("current"));
		b.resolve(result("stale"));
		await expect(first).resolves.toEqual(result("current"));
		await expect(joined).resolves.toEqual(result("current"));
		await expect(other).resolves.toEqual(result("stale"));
		expect(a.run).toHaveBeenCalledTimes(1);
	});

	it("refuses a third distinct concurrent check with the busy error", async () => {
		const a = controllable();
		const b = controllable();
		const c = jest.fn(async () => result("current"));
		const first = cachedForgeCheck("a", a.run);
		const second = cachedForgeCheck("b", b.run);
		await expect(cachedForgeCheck("c", c)).rejects.toThrow(SCANNER_FORGE_CHECK_BUSY);
		expect(c).not.toHaveBeenCalled();
		a.resolve(result("current"));
		b.resolve(result("current"));
		await Promise.all([first, second]);
	});

	it("frees a slot when a check resolves", async () => {
		const a = controllable();
		const b = controllable();
		const first = cachedForgeCheck("a", a.run);
		const second = cachedForgeCheck("b", b.run);
		a.resolve(result("current"));
		await first;
		await expect(cachedForgeCheck("c", async () => result("current"))).resolves.toEqual(
			result("current")
		);
		b.resolve(result("current"));
		await second;
	});

	it("frees a slot when a check rejects", async () => {
		const a = controllable();
		const b = controllable();
		const first = cachedForgeCheck("a", a.run);
		const second = cachedForgeCheck("b", b.run);
		a.reject(new Error("spawn failed"));
		await expect(first).rejects.toThrow("spawn failed");
		await expect(cachedForgeCheck("c", async () => result("current"))).resolves.toEqual(
			result("current")
		);
		b.resolve(result("current"));
		await second;
	});

	it("counts a cached result as no running check", async () => {
		await cachedForgeCheck("a", async () => result("current"));
		await cachedForgeCheck("b", async () => result("current"));
		const c = controllable();
		const d = controllable();
		const third = cachedForgeCheck("c", c.run);
		const fourth = cachedForgeCheck("d", d.run);
		c.resolve(result("current"));
		d.resolve(result("current"));
		await expect(Promise.all([third, fourth])).resolves.toHaveLength(2);
	});

	it("does not cache error results or rejections", async () => {
		const errored = jest
			.fn<Promise<ScannerForgeCheck>, []>()
			.mockResolvedValueOnce(result("error"))
			.mockResolvedValueOnce(result("current"));
		await expect(cachedForgeCheck("a", errored)).resolves.toEqual(result("error"));
		await expect(cachedForgeCheck("a", errored)).resolves.toEqual(result("current"));
		expect(errored).toHaveBeenCalledTimes(2);

		const rejected = jest
			.fn<Promise<ScannerForgeCheck>, []>()
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValueOnce(result("stale"));
		await expect(cachedForgeCheck("b", rejected)).rejects.toThrow("boom");
		await expect(cachedForgeCheck("b", rejected)).resolves.toEqual(result("stale"));
		expect(rejected).toHaveBeenCalledTimes(2);
	});

	it("frees the slot when the check throws before returning a promise", async () => {
		const throws = jest.fn((): Promise<ScannerForgeCheck> => {
			throw new Error("sync");
		});
		await expect(cachedForgeCheck("a", throws)).rejects.toThrow("sync");
		await expect(cachedForgeCheck("a", throws)).rejects.toThrow("sync");
		await expect(cachedForgeCheck("b", async () => result("current"))).resolves.toEqual(
			result("current")
		);
		await expect(cachedForgeCheck("c", async () => result("current"))).resolves.toEqual(
			result("current")
		);
	});
});
