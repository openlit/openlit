/**
 * Unified diff parsing shared by the server (stored +/- counts) and the diff
 * view. Hunk headers give each hunk's line counts, so a body line such as a
 * removed `-- note` comment (`--- note`) is never mistaken for a file header.
 */

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

export interface ParsedUnifiedDiff {
	/** Hunk headers and body lines, without file headers. */
	lines: string[];
	additions: number;
	deletions: number;
}

export function parseUnifiedDiff(diff: string): ParsedUnifiedDiff {
	const lines: string[] = [];
	let additions = 0;
	let deletions = 0;
	let oldLeft = 0;
	let newLeft = 0;
	for (const line of diff.split("\n")) {
		if (oldLeft > 0 || newLeft > 0) {
			lines.push(line);
			if (line.startsWith("+")) {
				additions += 1;
				newLeft -= 1;
			} else if (line.startsWith("-")) {
				deletions += 1;
				oldLeft -= 1;
			} else if (!line.startsWith("\\")) {
				oldLeft -= 1;
				newLeft -= 1;
			}
			continue;
		}
		const hunk = line.match(HUNK_HEADER);
		if (!hunk) continue;
		lines.push(line);
		oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
		newLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
	}
	return { lines, additions, deletions };
}
