import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import ScannerPage from "@/components/(playground)/scanner/scanner-page";
import type { ScannerForgeRun, ScannerJob } from "@/lib/platform/connectors/scanner/types";
import { formatBrowserDateTime } from "@/utils/date";
import {
	CANCEL,
	SCANNER_FORGE_CANCELLED,
	SCANNER_CLI_MENU,
	SCANNER_CONNECTOR_LABEL,
	SCANNER_FORGE_DONE,
	SCANNER_FORGE_FAILED,
	SCANNER_FORGE_FAILED_TITLE,
	SCANNER_FORGE_PARAMS_TITLE,
	SCANNER_FORGE_REGENERATE,
	SCANNER_FORGE_RUN,
	SCANNER_FORGE_RUN_LABEL,
	SCANNER_FORGE_RUN_PARAMS,
	SCANNER_FORGE_RUNTIME_MISSING_HINT,
	SCANNER_FORGE_UNSUPPORTED,
	SCANNER_FORGE_RUNNING_TITLE,
	SCANNER_FORGE_STATUS_CHECK_FAILED,
	SCANNER_FORGE_STATUS_CHECKING,
	SCANNER_MENU_ANALYZER,
	SCANNER_MENU_FORGE,
	SCANNER_RUN_DEFAULTS,
	SCANNER_RUN_MENU,
	SCANNER_RUNTIME_CHECKING,
	SCANNER_TAB_ANALYZER,
	SCANNER_TAB_FORGE,
} from "@/constants/messages/en";

jest.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(""),
}));

jest.mock("next/image", () => ({
	__esModule: true,
	default: () => <span />,
}));

jest.mock("sonner", () => ({
	toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn() },
}));

jest.mock("@/store", () => ({
	useRootStore: (selector: (state: unknown) => unknown) => selector({}),
}));

jest.mock("@/utils/api", () => ({
	getRequestHeaders: (headers?: Record<string, string>) => headers || {},
}));

jest.mock("@/selectors/project", () => ({
	getCurrentProject: () => ({ id: "proj-1" }),
	getCurrentProjectEnvironment: () => "production",
}));

jest.mock("@/components/(playground)/feature-page-header", () => ({
	__esModule: true,
	default: ({ title, actions }: { title: string; actions?: ReactNode }) => (
		<div>
			<h1>{title}</h1>
			{actions}
		</div>
	),
}));

jest.mock("@/components/(playground)/telemetry-source/data-sources-page", () => ({
	SourceFormDialog: () => null,
}));

// The real panel probes /api/scanners/runtime; most tests leave it out.
let useRuntimePanel = false;
jest.mock("@/components/(playground)/scanner/scanner-runtime-panel", () => ({
	__esModule: true,
	default: (props: Record<string, unknown>) => {
		if (!useRuntimePanel) return null;
		const Real = jest.requireActual("@/components/(playground)/scanner/scanner-runtime-panel").default;
		return <Real {...props} />;
	},
}));

jest.mock("@/components/(playground)/scanner/scanner-workspace", () => ({
	__esModule: true,
	formatDuration: () => "—",
	Stat: () => null,
	default: () => <div data-testid="analyzer-workspace" />,
}));

jest.mock("@/components/common/markdown", () => ({
	__esModule: true,
	default: ({ content }: { content: string }) => <div>{content}</div>,
}));

jest.mock("@/components/(playground)/scanner/scanner-finding-sheet", () => ({
	__esModule: true,
	default: () => null,
}));

class ResizeObserverMock {
	observe() {}
	unobserve() {}
	disconnect() {}
}
Object.defineProperty(global, "ResizeObserver", { writable: true, value: ResizeObserverMock });
// Radix Select needs these in jsdom.
Element.prototype.scrollIntoView = jest.fn();
Element.prototype.hasPointerCapture = jest.fn(() => false);
Element.prototype.releasePointerCapture = jest.fn();

const TARGET = "https://github.com/anthropics/claude-agent-sdk-demos";
const JOB: ScannerJob = {
	id: "job:1",
	status: "succeeded",
	target: TARGET,
	startedAt: "2026-11-09T10:45:45.000Z",
	findingCount: 42,
	report: { sdks: ["claude_agent_sdk"], mcpCount: 1 } as ScannerJob["report"],
};
const FORGE_RUN: ScannerForgeRun = {
	id: "forge:1",
	status: "succeeded",
	target: TARGET,
	policies: ["claude_sdk", "mcp"],
	policySource: { kind: "scan", jobId: "job:1", scannedAt: JOB.startedAt },
	fileName: "SKILL.md",
	startedAt: "2026-11-10T11:32:08.000Z",
};

type Connector = {
	id: string;
	name: string;
	type: string;
	settings: string;
	jobs: ScannerJob[];
	forgeRuns: ScannerForgeRun[];
	capabilities?: { forge?: boolean };
};

let connector: Connector;
let otherConnectors: Connector[];
let forgeResponse: (init: RequestInit) => Promise<unknown>;
let runtimeResponse: () => Promise<unknown>;
let checkResponse: () => Promise<unknown>;
const fetchMock = jest.fn();

function connectorWith(over: Partial<Connector> = {}): Connector {
	return {
		id: "scanner:1",
		name: "Trustabl – agent SDK demos",
		type: "trustabl",
		settings: JSON.stringify({ target: TARGET }),
		jobs: [JOB],
		forgeRuns: [],
		capabilities: { forge: true },
		...over,
	};
}

function json(body: unknown, ok = true) {
	return Promise.resolve({ ok, json: async () => body });
}

beforeEach(() => {
	jest.clearAllMocks();
	connector = connectorWith();
	otherConnectors = [];
	forgeResponse = () => json({ run: FORGE_RUN });
	checkResponse = () => json({ check: { status: "current", message: "up to date", checkedAt: "x" } });
	useRuntimePanel = false;
	runtimeResponse = () => json({ runtime: { installed: true, forge: { flags: [], policies: [] } } });
	fetchMock.mockImplementation((url: string, init: RequestInit = {}) => {
		if (url === "/api/scanners") return json({ connectors: [connector, ...otherConnectors] });
		if (url === "/api/scanners/runtime") return runtimeResponse();
		if (url === "/api/connectors/types") return json({ types: [] });
		if (url === "/api/scanners/scanner%3A1/forge" && init.method === "POST") return forgeResponse(init);
		if (url.endsWith("/check")) return checkResponse();
		if (url.includes("/forge/")) {
			const runId = decodeURIComponent(url.split("/forge/")[1].split("/")[0]);
			return json({ run: { ...FORGE_RUN, id: runId, content: "# skill" } });
		}
		return json({});
	});
	global.fetch = fetchMock as unknown as typeof fetch;
});

async function openMenu() {
	const trigger = await screen.findByRole("button", { name: SCANNER_RUN_MENU });
	await waitFor(() => expect(trigger).toBeEnabled());
	fireEvent.keyDown(trigger, { key: "Enter" });
}

function connectorSelect() {
	return screen.getByLabelText(SCANNER_CONNECTOR_LABEL, { selector: "[role=combobox]" });
}

function runPicker() {
	return screen.getByLabelText(SCANNER_FORGE_RUN_LABEL, { selector: "[role=combobox]" });
}

async function chooseOption(trigger: HTMLElement, name: string) {
	fireEvent.keyDown(trigger, { key: "Enter" });
	fireEvent.keyDown(await screen.findByRole("option", { name: new RegExp(name) }), { key: "Enter" });
}

function forgeCall() {
	return fetchMock.mock.calls.find(
		([url, init]) => url === "/api/scanners/scanner%3A1/forge" && init?.method === "POST"
	);
}

describe("ScannerPage Forge", () => {
	it("shows the findings and skill tabs and menu groups for connectors that support forge", async () => {
		render(<ScannerPage />);
		expect(await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_ANALYZER) })).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) })).toBeInTheDocument();
		await openMenu();
		expect(await screen.findByText(SCANNER_MENU_ANALYZER)).toBeInTheDocument();
		expect(screen.getByText(SCANNER_MENU_FORGE)).toBeInTheDocument();
	});

	it("links each scanner tab to its panel", async () => {
		connector = connectorWith({ forgeRuns: [FORGE_RUN] });
		render(<ScannerPage />);
		const analyzer = await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_ANALYZER) });
		const analyzerPanel = document.getElementById(analyzer.getAttribute("aria-controls") || "");
		expect(analyzerPanel).toHaveAttribute("role", "tabpanel");
		expect(within(analyzerPanel as HTMLElement).getByTestId("analyzer-workspace")).toBeInTheDocument();

		const forge = screen.getByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) });
		fireEvent.mouseDown(forge);
		await waitFor(() => expect(forge).toHaveAttribute("aria-selected", "true"));
		const forgePanel = document.getElementById(forge.getAttribute("aria-controls") || "");
		expect(forgePanel).toHaveAttribute("role", "tabpanel");
		expect(forgePanel).not.toBe(analyzerPanel);
		expect(screen.queryByTestId("analyzer-workspace")).not.toBeInTheDocument();
	});

	it.each([
		["no capabilities", undefined],
		["an empty capability map", {}],
		["forge set to false", { forge: false }],
		["a truthy forge value that is not true", { forge: "true" }],
	])("hides the skill tab and menu when the scanner type lacks forge (%s)", async (_case, capabilities) => {
		connector = connectorWith({ capabilities: capabilities as Connector["capabilities"] });
		render(<ScannerPage />);
		await screen.findByTestId("analyzer-workspace");
		expect(screen.queryByRole("tab")).not.toBeInTheDocument();
		await openMenu();
		await screen.findByRole("menuitem", { name: SCANNER_RUN_DEFAULTS });
		expect(screen.queryByText(SCANNER_MENU_ANALYZER)).not.toBeInTheDocument();
		expect(screen.queryByText(SCANNER_MENU_FORGE)).not.toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: new RegExp(SCANNER_FORGE_RUN) })).not.toBeInTheDocument();
	});

	it("runs Forge with policies prefilled from the latest Analyzer scan", async () => {
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		await waitFor(() => expect(toast.success).toHaveBeenCalledWith(SCANNER_FORGE_DONE, expect.anything()));
		expect(JSON.parse(String(forgeCall()?.[1]?.body))).toEqual({
			target: TARGET,
			policies: ["claude_sdk", "mcp"],
			sourceJobId: "job:1",
		});
	});

	it("shows the running state and cancels the request", async () => {
		forgeResponse = (init) =>
			new Promise((_, reject) => {
				init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
			});
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		expect(await screen.findByText(SCANNER_FORGE_RUNNING_TITLE)).toBeInTheDocument();
		expect(screen.getByText("$ trustabl forge --policy claude_sdk,mcp")).toBeInTheDocument();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: CANCEL }));
		});
		await waitFor(() => expect(toast.info).toHaveBeenCalledWith(SCANNER_FORGE_CANCELLED, expect.anything()));
		await waitFor(() => expect(screen.queryByText(SCANNER_FORGE_RUNNING_TITLE)).not.toBeInTheDocument());
	});

	it("refreshes until a forge run still going on the server finishes", async () => {
		connector = connectorWith({ forgeRuns: [{ ...FORGE_RUN, status: "running" }] });
		render(<ScannerPage />);
		await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) });
		const loads = () => fetchMock.mock.calls.filter(([url]) => url === "/api/scanners").length;
		await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
		const settled = loads();
		connector = connectorWith({ forgeRuns: [FORGE_RUN] });
		await waitFor(() => expect(loads()).toBeGreaterThan(settled), { timeout: 5000 });
	});

	it("keeps the running card on screen while it refreshes", async () => {
		connector = connectorWith({ forgeRuns: [{ ...FORGE_RUN, status: "running", command: "trustabl forge --policy mcp" }] });
		render(<ScannerPage />);
		fireEvent.mouseDown(await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) }));
		expect(await screen.findByText(SCANNER_FORGE_RUNNING_TITLE)).toBeInTheDocument();
		await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
		const settled = fetchMock.mock.calls.length;
		let release: () => void = () => undefined;
		const base = fetchMock.getMockImplementation()!;
		fetchMock.mockImplementation((url: string, init?: RequestInit) =>
			url === "/api/scanners"
				? new Promise((resolve) => {
						release = () => resolve(base(url, init));
					})
				: base(url, init)
		);
		await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(settled), { timeout: 5000 });
		expect(screen.getByText(SCANNER_FORGE_RUNNING_TITLE)).toBeInTheDocument();
		await act(async () => release());
	});

	it("stays on the repository it just forged", async () => {
		const other = "https://github.com/acme/forged";
		forgeResponse = () => {
			connector = connectorWith({ forgeRuns: [{ ...FORGE_RUN, id: "forge:2", target: other }] });
			return json({ run: { ...FORGE_RUN, id: "forge:2", target: other } });
		};
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: new RegExp(SCANNER_FORGE_RUN_PARAMS) }));
		fireEvent.change(await screen.findByLabelText("Repository URL"), { target: { value: other } });
		fireEvent.click(screen.getByRole("button", { name: SCANNER_FORGE_RUN }));
		await waitFor(() => expect(toast.success).toHaveBeenCalledWith(SCANNER_FORGE_DONE, expect.anything()));
		await waitFor(() => expect(screen.getByText("acme/forged")).toBeInTheDocument());
		await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
		expect(screen.getByText("acme/forged")).toBeInTheDocument();
	});

	it("keeps the connector chosen while Forge was running", async () => {
		otherConnectors = [connectorWith({ id: "scanner:2", name: "Second scanner" })];
		let finish: () => void = () => undefined;
		forgeResponse = () =>
			new Promise((resolve) => {
				finish = () => resolve({ ok: true, json: async () => ({ run: FORGE_RUN }) });
			});
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		expect(await screen.findByText(SCANNER_FORGE_RUNNING_TITLE)).toBeInTheDocument();
		await chooseOption(connectorSelect(), "Second scanner");
		await waitFor(() => expect(connectorSelect()).toHaveTextContent("Second scanner"));
		await act(async () => finish());
		await waitFor(() => expect(toast.success).toHaveBeenCalledWith(SCANNER_FORGE_DONE, expect.anything()));
		await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
		expect(connectorSelect()).toHaveTextContent("Second scanner");
	});

	it("shows a failed regeneration instead of the previous skill", async () => {
		forgeResponse = () => {
			connector = connectorWith({ forgeRuns: [FORGE_RUN] });
			return json({ run: FORGE_RUN });
		};
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		await waitFor(() => expect(toast.success).toHaveBeenCalledWith(SCANNER_FORGE_DONE, expect.anything()));
		forgeResponse = () => {
			const failed: ScannerForgeRun = { ...FORGE_RUN, id: "forge:2", status: "failed", error: "boom" };
			connector = connectorWith({ forgeRuns: [failed, FORGE_RUN] });
			return json({ err: "boom", run: failed }, false);
		};
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("boom", expect.anything()));
		expect(await screen.findByText(SCANNER_FORGE_FAILED_TITLE)).toBeInTheDocument();
	});

	describe("Forge tab freshness badge", () => {
		beforeEach(() => {
			connector = connectorWith({ forgeRuns: [FORGE_RUN] });
		});

		it("shows Checking… on the tab while the check is pending", async () => {
			checkResponse = () => new Promise(() => {});
			render(<ScannerPage />);
			const tab = await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) });
			fireEvent.mouseDown(tab);
			expect(await within(tab).findByText(SCANNER_FORGE_STATUS_CHECKING)).toBeInTheDocument();
		});

		it("shows Check failed on the tab with the reason as title", async () => {
			checkResponse = () => json({ err: "boom" }, false);
			render(<ScannerPage />);
			const tab = await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) });
			fireEvent.mouseDown(tab);
			const badge = await within(tab).findByText(SCANNER_FORGE_STATUS_CHECK_FAILED);
			expect(badge).toHaveAttribute("title", "boom");
		});
	});

	it("shows a clean error when the forge request returns a non-JSON page", async () => {
		forgeResponse = () =>
			Promise.resolve({
				ok: false,
				status: 504,
				json: async () => {
					throw new SyntaxError("Unexpected token '<'");
				},
			});
		render(<ScannerPage />);
		fireEvent.mouseDown(await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) }));
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith(SCANNER_FORGE_FAILED, expect.anything()));
	});

	it("keeps the chosen run when Forge is rejected before it runs", async () => {
		const newer: ScannerForgeRun = { ...FORGE_RUN, id: "forge:2", startedAt: "2026-11-12T09:00:00.000Z" };
		connector = connectorWith({ forgeRuns: [newer, FORGE_RUN] });
		forgeResponse = () => json("Rejected before running", false);
		render(<ScannerPage />);
		fireEvent.mouseDown(await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) }));
		await waitFor(() => expect(runPicker()).toHaveTextContent(formatBrowserDateTime(newer.startedAt)));
		await chooseOption(runPicker(), formatBrowserDateTime(FORGE_RUN.startedAt));
		await waitFor(() => expect(runPicker()).toHaveTextContent(formatBrowserDateTime(FORGE_RUN.startedAt)));
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Rejected before running", expect.anything()));
		await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
		expect(runPicker()).toHaveTextContent(formatBrowserDateTime(FORGE_RUN.startedAt));
	});

	it("shows the running card only on the connector that is forging", async () => {
		otherConnectors = [connectorWith({ id: "scanner:2", name: "Second scanner" })];
		forgeResponse = () => new Promise(() => undefined);
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ }));
		expect(await screen.findByText(SCANNER_FORGE_RUNNING_TITLE)).toBeInTheDocument();
		await chooseOption(connectorSelect(), "Second scanner");
		await waitFor(() => expect(connectorSelect()).toHaveTextContent("Second scanner"));
		await waitFor(() => expect(screen.queryByText(SCANNER_FORGE_RUNNING_TITLE)).not.toBeInTheDocument());
		await openMenu();
		expect(await screen.findByRole("menuitem", { name: /^Generate skill Generate/ })).not.toHaveAttribute(
			"aria-disabled",
			"true"
		);
		fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" });
		await chooseOption(connectorSelect(), "Trustabl");
		expect(await screen.findByText(SCANNER_FORGE_RUNNING_TITLE)).toBeInTheDocument();
	});

	it("opens the parameters dialog when no Analyzer scan can prefill policies", async () => {
		connector = connectorWith({ jobs: [] });
		render(<ScannerPage />);
		await openMenu();
		fireEvent.click(await screen.findByRole("menuitem", { name: /^Generate skill Choose/ }));
		expect(await screen.findByText(SCANNER_FORGE_PARAMS_TITLE)).toBeInTheDocument();
		expect(forgeCall()).toBeUndefined();
	});

	it("lists repositories that only have forge runs", async () => {
		connector = connectorWith({
			jobs: [],
			settings: "{}",
			forgeRuns: [{ ...FORGE_RUN, target: "https://github.com/acme/forged" }],
		});
		render(<ScannerPage />);
		expect(await screen.findByText("acme/forged")).toBeInTheDocument();
	});

	describe("when the runtime cannot run Forge", () => {
		async function openForgeTab() {
			useRuntimePanel = true;
			render(<ScannerPage />);
			fireEvent.mouseDown(await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) }));
			return screen.findByRole("button", { name: SCANNER_FORGE_RUN });
		}

		it("disables Forge when the CLI is not installed", async () => {
			runtimeResponse = () => json({ runtime: { installed: false } });
			const panelButton = await openForgeTab();
			await waitFor(() => expect(panelButton).toBeDisabled());
			expect(panelButton).toHaveAttribute("title", SCANNER_FORGE_RUNTIME_MISSING_HINT);
			// A disabled button gets no pointer events, so the wrapper has to carry the reason.
			expect(panelButton.parentElement).toHaveAttribute("title", SCANNER_FORGE_RUNTIME_MISSING_HINT);
			await openMenu();
			const items = [
				await screen.findByRole("menuitem", { name: new RegExp(`^${SCANNER_FORGE_RUN}(?! with)`) }),
				screen.getByRole("menuitem", { name: new RegExp(`^${SCANNER_FORGE_RUN_PARAMS}`) }),
			];
			for (const item of items) {
				expect(item).toHaveAttribute("aria-disabled", "true");
				expect(item).toHaveTextContent(SCANNER_FORGE_RUNTIME_MISSING_HINT);
			}
		});

		it("disables Forge when the CLI has no forge command", async () => {
			runtimeResponse = () => json({ runtime: { installed: true, forge: undefined } });
			const panelButton = await openForgeTab();
			await waitFor(() => expect(panelButton).toBeDisabled());
			expect(panelButton).toHaveAttribute("title", SCANNER_FORGE_UNSUPPORTED);
			expect(panelButton.parentElement).toHaveAttribute("title", SCANNER_FORGE_UNSUPPORTED);
		});

		it("disables Regenerate on a stored run", async () => {
			connector = connectorWith({ forgeRuns: [FORGE_RUN] });
			runtimeResponse = () => json({ runtime: { installed: false } });
			useRuntimePanel = true;
			render(<ScannerPage />);
			fireEvent.mouseDown(await screen.findByRole("tab", { name: new RegExp(SCANNER_TAB_FORGE) }));
			const regenerate = await screen.findByRole("button", { name: SCANNER_FORGE_REGENERATE });
			await waitFor(() => expect(regenerate).toBeDisabled());
			expect(regenerate).toHaveAttribute("title", SCANNER_FORGE_RUNTIME_MISSING_HINT);
			expect(regenerate.parentElement).toHaveAttribute("title", SCANNER_FORGE_RUNTIME_MISSING_HINT);
		});

		it("keeps Forge enabled while the runtime is being probed", async () => {
			runtimeResponse = () => new Promise(() => undefined);
			const panelButton = await openForgeTab();
			expect(panelButton).toBeEnabled();
			expect(panelButton).not.toHaveAttribute("title");
			expect(panelButton.parentElement).not.toHaveAttribute("title");
			await openMenu();
			expect(await screen.findByRole("menuitem", { name: new RegExp(`^${SCANNER_FORGE_RUN}(?! with)`) })).not.toHaveAttribute(
				"aria-disabled"
			);
		});

		it("keeps Forge enabled when the probe fails", async () => {
			runtimeResponse = () => json({ err: "boom" }, false);
			const panelButton = await openForgeTab();
			await waitFor(() =>
				expect(screen.getByRole("button", { name: SCANNER_CLI_MENU })).not.toHaveTextContent(
					SCANNER_RUNTIME_CHECKING
				)
			);
			expect(panelButton).toBeEnabled();
			expect(panelButton).not.toHaveAttribute("title");
		});

		it("forgets a blocked runtime when the connector is no longer Trustabl", async () => {
			otherConnectors = [connectorWith({ id: "scanner:2", name: "Second scanner", type: "other" })];
			runtimeResponse = () => json({ runtime: { installed: false } });
			const panelButton = await openForgeTab();
			await waitFor(() => expect(panelButton).toBeDisabled());
			await chooseOption(connectorSelect(), "Second scanner");
			await waitFor(() => expect(connectorSelect()).toHaveTextContent("Second scanner"));
			await waitFor(() => expect(screen.queryByRole("button", { name: SCANNER_CLI_MENU })).not.toBeInTheDocument());
			await waitFor(() => expect(screen.getByRole("button", { name: SCANNER_FORGE_RUN })).toBeEnabled());
			expect(screen.getByRole("button", { name: SCANNER_FORGE_RUN })).not.toHaveAttribute("title");
		});

		it("keeps a blocked runtime when switching between Trustabl connectors", async () => {
			otherConnectors = [connectorWith({ id: "scanner:2", name: "Second scanner" })];
			runtimeResponse = () => json({ runtime: { installed: false } });
			const panelButton = await openForgeTab();
			await waitFor(() => expect(panelButton).toBeDisabled());
			const probes = () => fetchMock.mock.calls.filter(([url]) => url === "/api/scanners/runtime").length;
			expect(probes()).toBe(1);
			await chooseOption(connectorSelect(), "Second scanner");
			await waitFor(() => expect(connectorSelect()).toHaveTextContent("Second scanner"));
			const button = screen.getByRole("button", { name: SCANNER_FORGE_RUN });
			expect(button).toBeDisabled();
			expect(button).toHaveAttribute("title", SCANNER_FORGE_RUNTIME_MISSING_HINT);
			// The runtime is server-wide, so the panel is not probed again.
			expect(probes()).toBe(1);
		});
	});
});
