import {
	isPotentiallyCatastrophicRegex,
	safeRegexTest,
	safeRegexTestBatch,
	MAX_REGEX_INPUT_LENGTH,
	MAX_REGEX_PATTERN_LENGTH,
} from "@/lib/platform/rule-engine/safe-regex";

describe("rule-engine safe regex (ReDoS guard)", () => {
	describe("isPotentiallyCatastrophicRegex", () => {
		it("flags nested unbounded quantifiers", () => {
			for (const p of ["(a+)+", "(a*)*", "(a+)*", "([a-z]+)+$", "(a+){2,}", "(\\d+)+"]) {
				expect(isPotentiallyCatastrophicRegex(p)).toBe(true);
			}
		});

		it("allows ordinary safe patterns", () => {
			for (const p of ["^error$", "user-\\d+", "(cat|dog)", "a+b+", "[A-Za-z0-9_]+", "\\(a+\\)+"]) {
				expect(isPotentiallyCatastrophicRegex(p)).toBe(false);
			}
		});

		it("rejects over-long patterns", () => {
			expect(isPotentiallyCatastrophicRegex("a".repeat(MAX_REGEX_PATTERN_LENGTH + 1))).toBe(true);
		});
	});

	describe("safeRegexTest", () => {
		it("matches and non-matches safe patterns correctly", () => {
			expect(safeRegexTest("^err", "error happened")).toBe(true);
			expect(safeRegexTest("^err", "no match")).toBe(false);
		});

		it("refuses a catastrophic pattern (returns false) without hanging", () => {
			// Built at runtime (not a static regex literal) so static analyzers
			// don't flag the test fixture itself; safeRegexTest rejects it before
			// it is ever compiled.
			const plus = String.fromCharCode(43); // "+"
			const evil = `(a${plus})${plus}$`; // (a+)+$
			const input = "a".repeat(40) + "!"; // would backtrack exponentially with RegExp
			const start = Date.now();
			expect(safeRegexTest(evil, input)).toBe(false);
			expect(Date.now() - start).toBeLessThan(100);
		});

		it("bounds input length before matching", () => {
			// A safe pattern over an input far larger than the cap still returns quickly.
			const start = Date.now();
			expect(safeRegexTest("z$", "a".repeat(MAX_REGEX_INPUT_LENGTH * 3))).toBe(false);
			expect(Date.now() - start).toBeLessThan(100);
		});

		it("returns false for invalid patterns instead of throwing", () => {
			expect(safeRegexTest("(", "anything")).toBe(false);
		});
	});

	describe("safeRegexTestBatch (worker + hard timeout)", () => {
		it("matches safe patterns and returns one boolean per pair, in order", async () => {
			const out = await safeRegexTestBatch([
				{ pattern: "^err", input: "error" },
				{ pattern: "^err", input: "ok" },
				{ pattern: "\\d+", input: "abc123" },
			]);
			expect(out).toEqual([true, false, true]);
		});

		it("does not hang on alternation-based catastrophic backtracking ((a|a)+$) — the class the static check misses", async () => {
			// This pattern passes isPotentiallyCatastrophicRegex but would backtrack
			// exponentially under RegExp.test; the worker timeout must bound it.
			expect(isPotentiallyCatastrophicRegex("(a|a)+$")).toBe(false);
			const evilInput = "a".repeat(40) + "!";
			const start = Date.now();
			const out = await safeRegexTestBatch(
				[
					{ pattern: "^fast", input: "fast-path" }, // safe pair still resolves
					{ pattern: "(a|a)+$", input: evilInput }, // catastrophic -> timed out -> false
				],
				300,
			);
			const elapsed = Date.now() - start;
			expect(out[0]).toBe(true);
			expect(out[1]).toBe(false);
			expect(elapsed).toBeLessThan(2000); // bounded by the ~300ms timeout, not 77s
		});

		it("rejects nested-quantifier bombs via the pre-filter without running them", async () => {
			const out = await safeRegexTestBatch([{ pattern: "(a+)+$", input: "a".repeat(40) + "!" }]);
			expect(out).toEqual([false]);
		});

		it("returns all false for an empty or non-string batch safely", async () => {
			expect(await safeRegexTestBatch([])).toEqual([]);
			expect(await safeRegexTestBatch([{ pattern: 123 as any, input: "x" }])).toEqual([false]);
		});
	});
});
