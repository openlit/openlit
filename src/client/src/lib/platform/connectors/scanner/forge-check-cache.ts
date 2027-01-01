/**
 * Short-lived cache and concurrency cap for skill checks.
 *
 * A check is a read, but each one spawns the scanner CLI. Reloads or several
 * viewers of the same run share one result for a while, and only a few checks
 * run at once. State is per server process.
 */

import type { ScannerForgeCheck } from "./types";
import { SCANNER_FORGE_CHECK_BUSY } from "@/constants/messages/en";

export const FORGE_CHECK_FRESH_MS = 10 * 60 * 1000;
export const FORGE_CHECK_MAX_CONCURRENT = 2;

interface Entry {
	promise: Promise<ScannerForgeCheck>;
	/** Set once the check resolves with a cacheable result. */
	expiresAt?: number;
}

const entries = new Map<string, Entry>();
/** Entries whose check has not settled yet; its size is the running count. */
const running = new Set<Entry>();

function isFresh(entry: Entry, now: number): boolean {
	return entry.expiresAt !== undefined && now < entry.expiresAt;
}

function dropExpired(now: number) {
	entries.forEach((entry, key) => {
		if (!running.has(entry) && !isFresh(entry, now)) entries.delete(key);
	});
}

/**
 * Runs `run` for `key` unless a fresh result or an in-flight check exists.
 * Only `current` and `stale` results are kept; an `error` result or a
 * rejection is dropped so the next call runs again. Refuses with
 * SCANNER_FORGE_CHECK_BUSY when a new check would exceed the cap.
 */
export function cachedForgeCheck(
	key: string,
	run: () => Promise<ScannerForgeCheck>
): Promise<ScannerForgeCheck> {
	const now = Date.now();
	const existing = entries.get(key);
	if (existing && (running.has(existing) || isFresh(existing, now))) return existing.promise;

	dropExpired(now);
	if (running.size >= FORGE_CHECK_MAX_CONCURRENT) {
		return Promise.reject(new Error(SCANNER_FORGE_CHECK_BUSY));
	}

	const settle = (entry: Entry, cacheable: boolean) => {
		running.delete(entry);
		if (cacheable) entry.expiresAt = Date.now() + FORGE_CHECK_FRESH_MS;
		else if (entries.get(key) === entry) entries.delete(key);
	};
	// The executor turns a synchronous throw from `run` into a rejection.
	const entry: Entry = {
		promise: new Promise<ScannerForgeCheck>((resolve) => resolve(run())).then(
			(check) => {
				settle(entry, check.status === "current" || check.status === "stale");
				return check;
			},
			(error: unknown) => {
				settle(entry, false);
				throw error;
			}
		),
	};
	running.add(entry);
	entries.set(key, entry);
	return entry.promise;
}

export function __resetForgeCheckCacheForTests(): void {
	entries.clear();
	running.clear();
}
