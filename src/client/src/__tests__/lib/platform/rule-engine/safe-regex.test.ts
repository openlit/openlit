import {
	isPotentiallyCatastrophicRegex,
	safeRegexTest,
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
});
