/**
 * Guarded regex matching for the rule-engine *preview* path.
 *
 * Rule conditions with `operator: "regex"` store an author-supplied pattern.
 * The production evaluation path runs these in ClickHouse `match()` (RE2, which
 * is backtracking-free), but the preview route evaluates in Node with
 * `RegExp.test`. A pattern such as `(a+)+$` against a long non-matching string
 * backtracks exponentially and blocks the single-threaded event loop for the
 * whole instance (a ReDoS/DoS affecting every tenant on that server).
 *
 * Node has no reliable way to interrupt a running regex (it executes in C++, so
 * a `vm` timeout does not break out of it), so we instead refuse patterns that
 * can backtrack catastrophically and bound the input length before matching.
 */

export const MAX_REGEX_PATTERN_LENGTH = 1000;
export const MAX_REGEX_INPUT_LENGTH = 10_000;

/**
 * Conservative static check for the quantifier-nesting that produces
 * exponential backtracking (star height > 1): a quantified group whose body
 * itself contains an unbounded quantifier, e.g. `(a+)+`, `(a*)*`, `([a-z]+)*`,
 * `(a+){2,}`. It errs toward rejecting (returns true) rather than risk a pass,
 * and only affects the preview feature.
 */
export function isPotentiallyCatastrophicRegex(pattern: string): boolean {
	if (pattern.length > MAX_REGEX_PATTERN_LENGTH) return true;

	// Walk the pattern tracking group spans; when a group is immediately
	// followed by an unbounded quantifier (`*`, `+`, `{n,}`), flag it if the
	// group's body also contains an unbounded quantifier.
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

/**
 * Compile and test `pattern` against `input` with ReDoS guards. Returns `false`
 * (treated as "no match") when the pattern is rejected or invalid, never
 * throwing and never running an unbounded match.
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
