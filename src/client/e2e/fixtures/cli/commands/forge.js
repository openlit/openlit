/**
 * `forge check` reports a stale skill while `forge-stale` exists in the state
 * directory, and `E2E_FORGE_DELAY_MS` slows `forge --policy` down for screenshots.
 */
const { existsSync } = require("fs");
const { join } = require("path");

module.exports = function forge(args, cli) {
	if (args.includes("--help")) return { stdout: cli.fixture("forge-help.txt") };
	if (args[1] === "check") {
		return existsSync(join(cli.STATE, "forge-stale"))
			? { stdout: "outdated: generated from 9eca09d, current rules are 3f9c1e2\n", code: 1 }
			: { stdout: "up to date (rules: 9eca09d, schema 41)\n" };
	}
	if (args.includes("--policy")) {
		return { stdout: cli.fixture("forge-skill.md"), delayMs: Number(process.env.E2E_FORGE_DELAY_MS) || 0 };
	}
	return { stderr: cli.fixture("forge-no-policy.txt"), code: 1 };
};
