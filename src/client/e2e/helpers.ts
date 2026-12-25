import { expect, type Page } from "@playwright/test";
import { mkdirSync } from "fs";
import { join } from "path";

/** State directory shared with the fake CLI (see playwright.config.ts). */
export const STATE_DIR = process.env.E2E_STATE_DIR || "";
/** The repository the fake CLI scans for a URL target. */
export const SCAN_TARGET = "https://github.com/anthropics/claude-agent-sdk-demos";

const SCREENSHOTS = process.env.E2E_SCREENSHOTS_DIR;

/** Screenshot for docs and reviews; does nothing unless E2E_SCREENSHOTS_DIR is set. */
export async function capture(page: Page, name: string) {
	if (!SCREENSHOTS) return;
	mkdirSync(SCREENSHOTS, { recursive: true });
	// Let menus and dialogs finish fading in; spinners loop forever, so skip them.
	await page.evaluate(() =>
		Promise.all(
			document
				.getAnimations()
				.filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
				.map((animation) => animation.finished.catch(() => undefined))
		)
	);
	await page.screenshot({ path: join(SCREENSHOTS, `${name}.png`) });
}

/** Signs in as the seeded user. */
export async function signIn(page: Page) {
	await page.goto("/login");
	await page.locator("#email").fill("user@openlit.io");
	await page.locator("#password").fill("openlituser");
	await page.locator("button[type=submit]").click();
	await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

/** Mutations must be same-origin (CSRF middleware), as they are from the UI. */
export function sameOrigin(page: Page) {
	return { Origin: new URL(page.url()).origin };
}

type ScannerSummary = { id: string; jobs: { id: string; status: string; findings?: unknown[] }[] };

/** The first scanner connector of the current project, with its stored jobs. */
export async function firstScanner(page: Page): Promise<ScannerSummary | undefined> {
	const list = await page.request.get("/api/scanners");
	expect(list.ok(), await list.text()).toBeTruthy();
	const { connectors = [] } = (await list.json()) as { connectors?: ScannerSummary[] };
	return connectors[0];
}

/** Creates the Trustabl scanner connector for SCAN_TARGET unless one exists. */
export async function ensureScanner(page: Page): Promise<ScannerSummary> {
	const existing = await firstScanner(page);
	if (existing) return existing;
	const created = await page.request.post("/api/connectors", {
		headers: sameOrigin(page),
		data: {
			category: "scanner",
			type: "trustabl",
			name: "Trustabl – agent SDK demos",
			environment: "production",
			settings: { target: SCAN_TARGET },
		},
	});
	expect(created.ok(), await created.text()).toBeTruthy();
	const scanner = await firstScanner(page);
	expect(scanner).toBeDefined();
	return scanner!;
}
