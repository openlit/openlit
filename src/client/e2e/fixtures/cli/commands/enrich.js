/**
 * `trustabl enrich` for the e2e suite. It follows the mode in
 * `<state>/enrich-mode` (fix | noop | provider-error | declined) and waits
 * `<state>/enrich-delay-ms`, so the running state can be captured.
 */
const { readFileSync, writeFileSync } = require("fs");
const { join } = require("path");

/** Unified diff of a one-line change with three lines of context. */
function unifiedDiff(path, before, after, index) {
	const from = Math.max(0, index - 3);
	const to = Math.min(before.length, index + 4);
	const body = [];
	for (let line = from; line < to; line += 1) {
		if (line === index) body.push(`-${before[line]}`, `+${after[line]}`);
		else body.push(` ${before[line]}`);
	}
	const count = to - from;
	return [`--- a/${path}`, `+++ b/${path}`, `@@ -${from + 1},${count} +${from + 1},${count} @@`, ...body, ""].join("\n");
}

function enrich(args, { state }) {
	const input = JSON.parse(readFileSync(args[args.indexOf("--input") + 1], "utf8"));
	const repo = args[args.indexOf("--repo") + 1];
	const row = input.findings[0];
	const file = join(repo, row.file_path);
	const mode = state("enrich-mode") || "fix";
	const header = "enriching 1/1 findings (grouped by file)\n";
	if (mode === "provider-error") {
		return {
			stdout: JSON.stringify({ ...input, findings: [{ ...row, enriched: false }] }),
			stderr: `${header}warn: llm enrich ${row.file_path}: claude api: 401 Unauthorized (invalid x-api-key)\n`,
		};
	}
	// `declined` proposes the real fix but, like the CLI when its content
	// anchor check fails, does not write it.
	const fix = mode === "fix" || mode === "declined";
	const source = readFileSync(file, "utf8");
	const before = source.split("\n");
	const after = [...before];
	const range = { from: row.start_line - 1, to: row.end_line - 1 };
	const target = before.findIndex(
		(line, index) =>
			index >= range.from &&
			index <= range.to &&
			(fix ? line.includes('"Bash", ') : line.includes("description="))
	);
	after[target] = fix
		? before[target].replace('"Bash", ', "")
		: before[target].replace("Analyses research notes and renders charts.", "Analyses research notes and summarises them.");
	const diff = unifiedDiff(row.file_path, before, after, target);
	const explanation = fix
		? "Removed Bash from the data-analyst tools list, so delegated tasks can no longer run shell commands."
		: "Reworded the data-analyst description to drop the chart rendering it no longer needs.";
	if (mode === "declined") {
		return {
			stdout: JSON.stringify({
				...input,
				findings: [
					{
						...row,
						ai_explanation: explanation,
						ai_fix: explanation,
						line_start: target + 1,
						line_end: target + 1,
						replacement: after[target],
						diff,
						enriched: true,
					},
				],
			}),
			stderr: `${header}warn: skipping --apply fix for ${row.file_path} lines ${target + 1}-${target + 1} (${row.rule_id}): the file no longer matches what the model reviewed (changed since the scan?); left unchanged\n${diff}`,
		};
	}
	writeFileSync(`${file}.trustabl.bak`, source);
	writeFileSync(file, after.join("\n"));
	return {
		stdout: JSON.stringify({
			...input,
			findings: [
				{
					...row,
					ai_explanation: explanation,
					ai_fix: explanation,
					line_start: target + 1,
					line_end: target + 1,
					replacement: after[target],
					diff,
					enriched: true,
					applied: true,
				},
			],
		}),
		stderr: `${header}applied 1 fix(es) to ${row.file_path} (backup: ${row.file_path}.trustabl.bak)\n${diff}`,
	};
}

module.exports = (args, cli) => ({ ...enrich(args, cli), delayMs: Number(cli.state("enrich-delay-ms")) || 0 });
