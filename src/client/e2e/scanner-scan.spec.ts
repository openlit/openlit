import { expect, test } from "@playwright/test";
import { capture, ensureScanner, firstScanner, signIn } from "./helpers";

const BASH_FINDING = "Claude subagent is granted the Bash tool";
const WEB_FINDING = "Claude subagent is granted the WebSearch tool";

test("runs a scan and opens a finding", async ({ page }) => {
	await signIn(page);
	const scanner = await ensureScanner(page);
	const earlier = new Set(scanner.jobs.map((job) => job.id));

	await page.goto("/scanner");
	await page.getByRole("button", { name: "Run Analyzer", exact: true }).click();
	// Other specs may have scanned the same connector, so check this scan's own job.
	await expect
		.poll(async () => {
			const job = (await firstScanner(page))?.jobs.find((item) => !earlier.has(item.id));
			return job ? `${job.status} ${job.findings?.length ?? 0}` : "none";
		})
		.toBe("succeeded 2");
	await expect(page.getByText(BASH_FINDING).first()).toBeVisible();
	await expect(page.getByText(WEB_FINDING).first()).toBeVisible();
	await capture(page, "S01-scan-findings");

	await page.getByText(BASH_FINDING).first().click();
	await expect(page.getByRole("heading", { name: BASH_FINDING })).toBeVisible();
	await expect(page.getByText("CSDK-101", { exact: false }).first()).toBeVisible();
	await capture(page, "S02-finding-detail");
});
