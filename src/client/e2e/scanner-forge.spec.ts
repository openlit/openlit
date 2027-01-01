import { expect, test, type Page } from "@playwright/test";
import { rmSync, writeFileSync } from "fs";
import { join } from "path";
import { STATE_DIR, capture, ensureScanner, signIn } from "./helpers";

const STALE_FLAG = join(STATE_DIR, "forge-stale");
const DELAY_FILE = join(STATE_DIR, "forge-delay-ms");

async function openRunMenu(page: Page) {
	await page.getByRole("button", { name: "More scan options" }).click();
}

function forgeTab(page: Page) {
	return page.getByRole("tab", { name: /Pre-coding skill/ });
}

test.afterAll(() => {
	rmSync(STALE_FLAG, { force: true });
	rmSync(DELAY_FILE, { force: true });
});

test("forges, reviews and regenerates a pre-coding skill", async ({ page }) => {
	await signIn(page);
	await ensureScanner(page);

	// Scan: its SDKs prefill the skill policies.
	await page.goto("/scanner");
	await page.getByRole("button", { name: "Run scan", exact: true }).click();
	await expect(page.getByRole("tab", { name: /Findings\s*2/ })).toBeVisible();
	await expect(page.getByText("Claude subagent is granted the Bash tool")).toBeVisible();

	// F02: empty skill tab.
	await forgeTab(page).click();
	await expect(page.getByText("No pre-coding skill for this repository yet")).toBeVisible();
	await expect(page.getByText("Uses SDKs from the latest scan: claude_sdk, mcp")).toBeVisible();
	await capture(page, "F02-skill-tab-empty");

	// F01: run menu with the skill group.
	await openRunMenu(page);
	const runForge = page.getByRole("menuitem", { name: /Generate skill.*claude_sdk, mcp/ });
	await expect(runForge).toBeVisible();
	await capture(page, "F01-run-menu-analyzer-and-forge");
	// The fake CLI reads its pause from a file because the server env never reaches it.
	if (process.env.E2E_FORGE_DELAY_MS) writeFileSync(DELAY_FILE, process.env.E2E_FORGE_DELAY_MS);
	await runForge.click();

	// F04: running state, visible only when the fake CLI is slowed down.
	if (process.env.E2E_FORGE_DELAY_MS) {
		await expect(page.getByText("Generating pre-coding skill…", { exact: true })).toBeVisible();
		await expect(page.getByText("$ trustabl forge --policy claude_sdk,mcp")).toBeVisible();
		await capture(page, "F04-forge-running");
	}
	rmSync(DELAY_FILE, { force: true });

	// F05: skill panel.
	await expect(forgeTab(page).getByText("Current")).toBeVisible();
	await expect(page.getByRole("heading", { name: "trustabl-pre-coding · SKILL.md" })).toBeVisible();
	const rules = page.getByText("Rules", { exact: true }).locator("..").locator("..");
	await expect(rules).toContainText("75");
	await expect(page.getByRole("navigation", { name: "Outline" }).getByRole("button", { name: /Tool Rules/ }).first()).toBeVisible();
	await capture(page, "F05-skill-panel-preview");

	// F06: raw view and copy.
	await page.getByRole("tab", { name: "Raw SKILL.md" }).click();
	await expect(page.locator("pre").filter({ hasText: "name: trustabl-pre-coding" })).toBeVisible();
	await page.getByRole("button", { name: "Copy", exact: true }).click();
	await expect(page.getByText("SKILL.md copied to clipboard")).toBeVisible();
	await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
	await capture(page, "F06-skill-panel-raw-copied");
	expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("name: trustabl-pre-coding");

	// F03: parameters dialog, prefilled from the scan.
	await openRunMenu(page);
	await page.getByRole("menuitem", { name: "Generate skill with new parameters" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("button", { name: "claude_sdk" })).toHaveAttribute("aria-pressed", "true");
	await expect(dialog.getByRole("button", { name: "openai_sdk" })).toHaveAttribute("aria-pressed", "false");
	await capture(page, "F03-run-forge-parameters-dialog");
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog).toBeHidden();

	// F09: rules moved on; the skill check reports it as stale. The server keeps a
	// check result for a while, so a new run (a new cache key) is what sees the flag.
	writeFileSync(STALE_FLAG, "");
	await openRunMenu(page);
	await page.getByRole("menuitem", { name: /Generate skill.*claude_sdk, mcp/ }).click();
	await expect(page.getByText("This skill is stale. The rules changed after it was generated.")).toBeVisible();
	await expect(page.getByText(/outdated: generated from 9eca09d/)).toBeVisible();
	await capture(page, "F09-skill-stale-regenerate");
	rmSync(STALE_FLAG, { force: true });
	await page.getByRole("button", { name: "Regenerate" }).last().click();
	await expect(forgeTab(page).getByText("Current")).toBeVisible();

	await page.getByRole("combobox", { name: "Skill run" }).click();
	await expect(page.getByRole("option")).toHaveCount(3);
});
