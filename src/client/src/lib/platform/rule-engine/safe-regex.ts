/**
 * Guarded regex matching for the rule-engine *preview* path.
 *
 * Rule conditions with `operator: "regex"` store an author-supplied pattern.
 * The production evaluation path runs these in ClickHouse `match()` (RE2, which
 * is backtracking-free), but the preview route evaluates in Node with
 * `RegExp.test`. A pattern such as `(a+)+$` or `(a|a)+$` against a non-matching
 * string backtracks exponentially and blocks the single-threaded event loop for
 * the whole instance (a ReDoS/DoS affecting every tenant on that server).
 *
 * Static detection alone is insufficient — catastrophic backtracking has many
 * shapes (nested quantifiers, overlapping alternation, bounded repetition of an
 * unbounded group) and detecting all of them is undecidable. So the actual
 * matching runs in a worker thread with a hard wall-clock timeout: a pattern
 * that backtracks is terminated with the worker and treated as "no match",
 * never touching the main event loop. The static check below is kept only as a
 * cheap pre-filter so obvious bombs never even start.
 */

import { Worker } from "node:worker_threads";

export const MAX_REGEX_PATTERN_LENGTH = 1000;
export const MAX_REGEX_INPUT_LENGTH = 10_000;
export const DEFAULT_REGEX_BATCH_TIMEOUT_MS = 1000;

/**
 * Cheap static pre-filter for the quantifier-nesting that produces exponential
 * backtracking (star height > 1): a quantified group whose body itself contains
 * an unbounded quantifier, e.g. `(a+)+`, `(a*)*`, `([a-z]+)*`, `(a+){2,}`. This
 * is NOT a complete ReDoS detector (it misses alternation-based blow-ups like
 * `(a|a)+`); the worker timeout is the real guarantee. It only lets us reject
 * the obvious cases without spawning a worker.
 */
export function isPotentiallyCatastrophicRegex(pattern: string): boolean {
	if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return true;

	const unboundedAt = (s: string, i: number): boolean => {
		const c = s[i];
		if (c === "*" || c === "+") return true;
		if (c === "{") {
			const close = s.indexOf("}", i);
			if (close === -1) return false;
			// `{n,}` / `{n,m}` with no upper bound, or a large upper bound.
			return /^\{\d*,\d*\}$/.test(s.slice(i, close + 1)) && !/^\{\d+,\d+\}$/.test(s.slice(i, close + 1));
		}
		return false;
	};
	const bodyHasUnbounded = (body: string): boolean => {
		for (let i = 0; i < body.length; i++) {
			if (body[i] === "\\") {
				i++;
				continue;
			}
			if (body[i] === "*" || body[i] === "+") return true;
			if (body[i] === "{" && /\{\d*,\}/.test(body.slice(i, i + 8))) return true;
		}
		return false;
	};

	const stack: number[] = [];
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "(") {
			stack.push(i);
		} else if (ch === ")") {
			const open = stack.pop();
			if (open === undefined) continue;
			const next = i + 1;
			if (next < pattern.length && unboundedAt(pattern, next)) {
				if (bodyHasUnbounded(pattern.slice(open + 1, i))) return true;
			}
		}
	}
	return false;
}

// Worker body (CommonJS, run via eval). Tests each (pattern, input) pair and
// reports results one at a time, so a single catastrophic pair that hangs the
// worker does not lose the results already computed for earlier pairs — the
// parent terminates the worker on timeout and treats the rest as false.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('worker_threads');
const items = workerData.items;
const maxInput = workerData.maxInput;
for (let i = 0; i < items.length; i++) {
  let r = false;
  try {
    const input = String(items[i].input).slice(0, maxInput);
    r = new RegExp(items[i].pattern).test(input);
  } catch (e) { r = false; }
  parentPort.postMessage([i, r]);
}
parentPort.postMessage('done');
`;

/**
 * Evaluate many (pattern, input) pairs with a hard total timeout. Returns a
 * boolean per input pair, in order. A pair whose pattern is rejected by the
 * pre-filter, is invalid, or does not finish before the timeout is `false`.
 * Never runs user regex on the caller's (main) event loop.
 */
export async function safeRegexTestBatch(
	pairs: Array<{ pattern: unknown; input: unknown }>,
	timeoutMs: number = DEFAULT_REGEX_BATCH_TIMEOUT_MS,
): Promise<boolean[]> {
	const results = new Array(pairs.length).fill(false) as boolean[];

	// Pre-filter: only sound string pairs that pass the cheap check reach the worker.
	const toEval: Array<{ idx: number; pattern: string; input: string }> = [];
	pairs.forEach((p, idx) => {
		if (typeof p.pattern === "string" && typeof p.input === "string" && !isPotentiallyCatastrophicRegex(p.pattern)) {
			toEval.push({ idx, pattern: p.pattern, input: p.input });
		}
	});
	if (toEval.length === 0) return results;

	return await new Promise<boolean[]>((resolve) => {
		let settled = false;
		let worker: Worker | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			try {
				worker?.terminate();
			} catch {
				/* ignore */
			}
			resolve(results);
		};
		try {
			worker = new Worker(WORKER_SOURCE, {
				eval: true,
				workerData: {
					items: toEval.map((t) => ({ pattern: t.pattern, input: t.input })),
					maxInput: MAX_REGEX_INPUT_LENGTH,
				},
			});
		} catch {
			// worker_threads unavailable: fail safe (no matches) rather than run
			// unguarded regex on the main thread.
			resolve(results);
			return;
		}
		timer = setTimeout(finish, timeoutMs);
		worker.on("message", (m: unknown) => {
			if (m === "done") {
				finish();
				return;
			}
			if (Array.isArray(m) && typeof m[0] === "number") {
				results[toEval[m[0]].idx] = Boolean(m[1]);
			}
		});
		worker.on("error", finish);
		worker.on("exit", finish);
	});
}

/**
 * Synchronous best-effort test, kept for callers that cannot await. Uses only
 * the static pre-filter and is therefore NOT ReDoS-proof against alternation
 * blow-ups; prefer {@link safeRegexTestBatch} on any request path. Bounds input
 * length before matching.
 */
export function safeRegexTest(pattern: string, input: string): boolean {
	if (typeof pattern !== "string" || typeof input !== "string") return false;
	if (isPotentiallyCatastrophicRegex(pattern)) return false;
	const bounded = input.length > MAX_REGEX_INPUT_LENGTH ? input.slice(0, MAX_REGEX_INPUT_LENGTH) : input;
	try {
		return new RegExp(pattern).test(bounded);
	} catch {
		return false;
	}
}
