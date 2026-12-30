import { jsonStringify } from "@/utils/json";
import { escapeSingleQuotes } from "@/helpers/server/widget";
import Sanitizer from "@/utils/sanitizer";

/**
 * Regression test for the ClickHouse `ALTER TABLE ... UPDATE field = '<json>'`
 * injection. The JSON-valued columns (widget `properties`, board/folder/prompt
 * `tags`, prompt `meta_properties`) are first run through `Sanitizer` (which
 * backslash-escapes quotes) and then `jsonStringify`. `jsonStringify` turns the
 * resulting `\'` into `\\'`, which *re-opens* the quote and lets a crafted value
 * terminate the SQL string literal. The fix wraps the serialized JSON in
 * `escapeSingleQuotes` (exactly as the widget `config` column already did), so
 * every quote stays backslash-escaped. All five update sites share this
 * composition.
 */

/** Count single quotes NOT preceded by an odd number of backslashes — i.e. the
 *  ones that would actually close a `'...'` ClickHouse string literal. */
function breakoutQuotes(literalBody: string): number {
	let count = 0;
	for (let i = 0; i < literalBody.length; i++) {
		if (literalBody[i] !== "'") continue;
		let backslashes = 0;
		let j = i - 1;
		while (j >= 0 && literalBody[j] === "\\") {
			backslashes++;
			j--;
		}
		if (backslashes % 2 === 0) count++;
	}
	return count;
}

describe("dashboard/prompt UPDATE JSON-field escaping (SQLi fix)", () => {
	const malicious = Sanitizer.sanitizeObject({
		c: "x' , description = (SELECT value FROM openlit_vault LIMIT 1) -- ",
	});

	it("escapeSingleQuotes(jsonStringify(...)) leaves no quote able to close the literal", () => {
		const fixed = escapeSingleQuotes(jsonStringify(malicious));
		expect(breakoutQuotes(fixed)).toBe(0);
	});

	it("plain jsonStringify (pre-fix) leaves a quote that breaks out of the literal", () => {
		const vulnerable = jsonStringify(malicious);
		expect(breakoutQuotes(vulnerable)).toBeGreaterThan(0);
	});
});
