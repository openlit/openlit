/**
 * `trustabl forge` for the e2e suite. `forge check` reports a stale skill
 * while `forge-stale` exists in the state directory, and `forge --policy`
 * pauses for the milliseconds in its `forge-delay-ms` file for screenshots.
 */
const { existsSync } = require("fs");
const { join } = require("path");

module.exports = (args, { fixture, state, STATE }) => {
	if (args.includes("--help")) return { stdout: fixture("forge-help.txt") };
	if (args[1] === "check") {
		return existsSync(join(STATE, "forge-stale"))
			? { stdout: "outdated: generated from 9eca09d, current rules are 3f9c1e2\n", code: 1 }
			: { stdout: "up to date (rules: 9eca09d, schema 41)\n" };
	}
	if (args.includes("--policy")) {
		return { stdout: fixture("forge-skill.md"), delayMs: Number(state("forge-delay-ms")) || 0 };
	}
	return { stderr: fixture("forge-no-policy.txt"), code: 1 };
};
