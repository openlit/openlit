import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import ScannerFindingSheet from "@/components/(playground)/scanner/scanner-finding-sheet";
import type { ScannerEnrichRun, ScannerFinding, ScannerJob } from "@/lib/platform/connectors/scanner/types";
import {
	CANCEL,
	COPIED,
	COPY,
	RETRY,
	SCANNER_ENRICH,
	SCANNER_ENRICH_DIALOG_TITLE,
	SCANNER_ENRICH_DISCARD,
	SCANNER_ENRICH_FAILED_ERROR,
	SCANNER_ENRICH_FIX_COPIED,
	SCANNER_ENRICH_IN_PROGRESS,
	SCANNER_ENRICH_KEY_FROM_VAULT,
	SCANNER_ENRICH_LOAD_FAILED,
	SCANNER_ENRICH_COPY_FAILED,
	SCANNER_ENRICH_LOADING,
	SCANNER_ENRICH_NO_LOCATION,
	SCANNER_ENRICH_REVIEW_TITLE,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_ENRICH_RUNNING,
	SCANNER_ENRICH_MODEL_DEFAULT,
	SCANNER_ENRICH_RUNNING_TITLE,
	SCANNER_ENRICH_SECRET_UNSUPPORTED,
} from "@/constants/messages/en";

// Mirrors the enterprise gate: FeatureAccess renders nothing for a denied key.
let mockDeniedAccess: string[] = [];
jest.mock("@/components/rbac/feature-access", () => ({
	__esModule: true,
	default: ({ access, children }: { access: string; children: React.ReactNode }) =>
		mockDeniedAccess.includes(access) ? null : <>{children}</>,
}));

const mockCopy = jest.fn();
jest.mock("copy-to-clipboard", () => ({ __esModule: true, default: (...a: unknown[]) => mockCopy(...a) }));

const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({
	toast: {
		success: (...args: unknown[]) => mockToast.success(...args),
		error: (...args: unknown[]) => mockToast.error(...args),
	},
}));
jest.mock("@/utils/api", () => ({
	getRequestHeaders: (headers?: Record<string, string>) => ({ "x-test": "1", ...(headers || {}) }),
}));

class ResizeObserverMock {
	observe() {}
	unobserve() {}
	disconnect() {}
}
Object.defineProperty(global, "ResizeObserver", { writable: true, value: ResizeObserverMock });
Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { writable: true, value: jest.fn() });
Object.defineProperty(HTMLElement.prototype, "hasPointerCapture", { writable: true, value: () => false });

const FIX = 'Remove "Bash" from this subagent\'s tools list.';
const finding: ScannerFinding = {
	id: "f2",
	ruleId: "CSDK-101",
	severity: "high",
	path: "agent/agent.py",
	line: 4,
	endLine: 9,
	title: "Claude subagent is granted the Bash tool",
	fix: FIX,
};
const job: ScannerJob = {
	id: "job:1",
	status: "succeeded",
	target: "https://github.com/acme/agents",
	ref: "main",
	startedAt: "2026-11-12T00:00:00.000Z",
	findings: [{ id: "f1", ruleId: "META-005", severity: "info", title: "Rules skipped" }, finding],
};
const providers = [
	{ id: "anthropic", label: "Anthropic", envKey: "ANTHROPIC_API_KEY", hasKey: true, models: [] },
];

function run(overrides: Partial<ScannerEnrichRun> = {}): ScannerEnrichRun {
	return {
		id: "enrich:abc",
		status: "running",
		jobId: "job:1",
		alertNumber: 2,
		findingKey: "k",
		ruleId: "CSDK-101",
		target: job.target,
		provider: "anthropic",
		attempts: 1,
		attempt: 1,
		recheck: true,
		steps: [
			{ key: "clone", status: "done" },
			{ key: "enrich", status: "running" },
			{ key: "recheck", status: "pending" },
			{ key: "diff", status: "pending" },
		],
		startedAt: new Date().toISOString(),
		...overrides,
	};
}

class NotFound extends Error {}
type Handler = (url: string, init: RequestInit) => unknown;
let routes: Record<string, Handler>;
const NETWORK_DOWN = Symbol("network down");
const fetchMock = jest.fn(async (url: string, init: RequestInit = {}) => {
	const key = `${init.method || "GET"} ${url.split("?")[0]}`;
	const handler = routes[key];
	if (!handler) return { ok: false, status: 404, json: async () => "not found" };
	const body = handler(url, init);
	if (body === NETWORK_DOWN) throw new TypeError("Failed to fetch");
	if (body instanceof NotFound) return { ok: false, status: 404, json: async () => ({ err: body.message }) };
	if (body instanceof Error) return { ok: false, status: 400, json: async () => body.message };
	return { ok: true, status: 200, json: async () => body };
});

const BASE = "/api/scanners/scanner%3A1/enrich";

const other: ScannerFinding = { ...finding, id: "f3", line: 20, endLine: 21, title: "Another finding" };
const jobWithOther: ScannerJob = { ...job, findings: [...(job.findings || []), other] };

function sheet(props: Partial<{ open: boolean; finding: ScannerFinding; alertNumber: number }> = {}) {
	return (
		<ScannerFindingSheet
			open={props.open ?? true}
			finding={props.finding ?? finding}
			alertNumber={props.alertNumber ?? 2}
			job={jobWithOther}
			connectorId="scanner:1"
			capabilities={{ enrich: true }}
			onClose={jest.fn()}
		/>
	);
}

function renderSheet(
	props: Partial<{ finding: ScannerFinding; connectorId?: string; capabilities: { enrich?: boolean } }> = {}
) {
	return render(
		<ScannerFindingSheet
			open
			finding={props.finding ?? finding}
			alertNumber={2}
			job={job}
			connectorId={"connectorId" in props ? props.connectorId : "scanner:1"}
			capabilities={props.capabilities ?? { enrich: true }}
			onClose={jest.fn()}
		/>
	);
}

/** Enrich stays disabled until the latest run for the finding has loaded. */
async function enrichReady() {
	await waitFor(() => expect(screen.getByRole("button", { name: SCANNER_ENRICH })).toBeEnabled());
}

beforeEach(() => {
	jest.clearAllMocks();
	mockDeniedAccess = [];
	routes = {
		[`GET ${BASE}`]: () => ({ run: null }),
		[`GET ${BASE}/providers`]: () => ({ providers }),
	};
	global.fetch = fetchMock as unknown as typeof fetch;
	mockCopy.mockReturnValue(true);
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
});

afterEach(() => {
	jest.useRealTimers();
});

describe("ScannerFindingSheet suggested fix actions", () => {
	it("copies the suggested fix and confirms it", async () => {
		renderSheet();
		fireEvent.click(screen.getByRole("button", { name: COPY }));
		expect(mockCopy).toHaveBeenCalledWith(FIX);
		expect(await screen.findByRole("button", { name: COPIED })).toBeInTheDocument();
		expect(mockToast.success).toHaveBeenCalledWith(SCANNER_ENRICH_FIX_COPIED);
	});

	it("copies the fix without the async clipboard API", async () => {
		renderSheet();
		expect(navigator.clipboard).toBeUndefined();
		fireEvent.click(screen.getByRole("button", { name: COPY }));
		expect(mockCopy).toHaveBeenCalledWith(FIX);
		expect(mockToast.success).toHaveBeenCalledWith(SCANNER_ENRICH_FIX_COPIED);
		expect(mockToast.error).not.toHaveBeenCalled();
		await act(async () => undefined);
	});

	it("reports a failed copy and keeps the Copy label", async () => {
		mockCopy.mockReturnValue(false);
		renderSheet();
		fireEvent.click(screen.getByRole("button", { name: COPY }));
		expect(mockToast.error).toHaveBeenCalledWith(SCANNER_ENRICH_COPY_FAILED);
		expect(mockToast.success).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: COPY })).toBeInTheDocument();
		await act(async () => undefined);
	});

	it("disables Enrich with a reason when the finding has no code location", async () => {
		renderSheet({ finding: { ...finding, path: undefined, line: undefined } });
		await act(async () => undefined);
		const button = screen.getByRole("button", { name: SCANNER_ENRICH });
		expect(button).toBeDisabled();
		expect(button.closest("[title]")).toHaveAttribute("title", SCANNER_ENRICH_NO_LOCATION);
	});

	it("disables Enrich for secret findings", async () => {
		renderSheet({ finding: { ...finding, ruleId: "SECRET-ENV-001" } });
		await act(async () => undefined);
		const button = screen.getByRole("button", { name: SCANNER_ENRICH });
		expect(button).toBeDisabled();
		expect(button.closest("[title]")).toHaveAttribute("title", SCANNER_ENRICH_SECRET_UNSUPPORTED);
	});

	it("shows the no-location reason on a secret finding without a location", async () => {
		renderSheet({ finding: { ...finding, ruleId: "SECRET-ENV-001", path: undefined, line: undefined } });
		await act(async () => undefined);
		const button = screen.getByRole("button", { name: SCANNER_ENRICH });
		expect(button).toBeDisabled();
		expect(button.closest("[title]")).toHaveAttribute("title", SCANNER_ENRICH_NO_LOCATION);
	});

	it("keeps Enrich disabled until the latest run has loaded", async () => {
		jest.useFakeTimers();
		let loads = 0;
		routes[`GET ${BASE}`] = () => {
			loads += 1;
			return loads === 1 ? NETWORK_DOWN : { run: run({ status: "succeeded", diff: "--- a\n+++ b\n", steps: [] }) };
		};
		renderSheet();
		const button = screen.getByRole("button", { name: SCANNER_ENRICH });
		expect(button).toBeDisabled();
		expect(button.closest("[title]")).toHaveAttribute("title", SCANNER_ENRICH_LOADING);
		await act(async () => undefined);
		await act(async () => {
			jest.advanceTimersByTime(1000);
		});
		expect(screen.getByRole("button", { name: SCANNER_ENRICH })).toBeDisabled();
		await act(async () => {
			jest.advanceTimersByTime(1000);
		});
		expect(await screen.findByText(SCANNER_ENRICH_REVIEW_TITLE)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: SCANNER_ENRICH })).toBeEnabled();
	});

	it("says the run could not be loaded after repeated failures, and keeps Enrich disabled", async () => {
		jest.useFakeTimers();
		routes[`GET ${BASE}`] = () => NETWORK_DOWN;
		renderSheet();
		for (let i = 0; i < 8; i += 1) {
			await act(async () => {
				jest.advanceTimersByTime(1000);
			});
		}
		const button = screen.getByRole("button", { name: SCANNER_ENRICH });
		expect(button).toBeDisabled();
		expect(button.closest("[title]")).toHaveAttribute("title", SCANNER_ENRICH_LOAD_FAILED);
	});

	it("hides Enrich without a connector", () => {
		renderSheet({ connectorId: undefined });
		expect(screen.queryByRole("button", { name: SCANNER_ENRICH })).not.toBeInTheDocument();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("loads the latest run for the finding", async () => {
		routes[`GET ${BASE}`] = () => ({ run: run({ status: "succeeded", diff: "--- a\n+++ b\n", steps: [] }) });
		renderSheet();
		expect(await screen.findByText(SCANNER_ENRICH_REVIEW_TITLE)).toBeInTheDocument();
		expect(fetchMock).toHaveBeenCalledWith(
			`${BASE}?jobId=job%3A1&alertNumber=2`,
			expect.objectContaining({ headers: expect.objectContaining({ "x-test": "1" }) })
		);
	});

	it("starts Enrich from the dialog and shows the running panel", async () => {
		const posted: unknown[] = [];
		routes[`POST ${BASE}`] = (_url, init) => {
			posted.push(JSON.parse(String(init.body)));
			return { run: run() };
		};
		routes[`GET ${BASE}/enrich%3Aabc`] = () => ({ run: run() });
		renderSheet();
		await enrichReady();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH }));
		expect(await screen.findByText(SCANNER_ENRICH_DIALOG_TITLE)).toBeInTheDocument();
		await screen.findByText(SCANNER_ENRICH_KEY_FROM_VAULT("ANTHROPIC_API_KEY"));
		fireEvent.click(screen.getByRole("button", { name: "Generate fix with Anthropic" }));
		expect(await screen.findByText(SCANNER_ENRICH_RUNNING_TITLE(SCANNER_ENRICH_MODEL_DEFAULT))).toBeInTheDocument();
		expect(screen.getByText("Generating fix · Provider default")).toBeInTheDocument();
		expect(posted).toEqual([
			{ jobId: "job:1", alertNumber: 2, provider: "anthropic", attempts: 1, recheck: true, baseRef: "main" },
		]);
		expect(screen.getByRole("button", { name: SCANNER_ENRICH_IN_PROGRESS })).toBeDisabled();
	});

	it("shows the server error when a run cannot start", async () => {
		routes[`POST ${BASE}`] = () => new Error(SCANNER_ENRICH_RUNNING);
		renderSheet();
		await enrichReady();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH }));
		await screen.findByText(SCANNER_ENRICH_KEY_FROM_VAULT("ANTHROPIC_API_KEY"));
		fireEvent.click(screen.getByRole("button", { name: "Generate fix with Anthropic" }));
		await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(SCANNER_ENRICH_RUNNING));
	});

	it("polls a running run until it finishes", async () => {
		jest.useFakeTimers();
		let polls = 0;
		routes[`GET ${BASE}`] = () => ({ run: run() });
		routes[`GET ${BASE}/enrich%3Aabc`] = () => {
			polls += 1;
			return { run: run({ status: "succeeded", diff: "--- a\n+++ b\n", steps: [] }) };
		};
		renderSheet();
		expect(await screen.findByRole("button", { name: SCANNER_ENRICH_IN_PROGRESS })).toBeDisabled();
		await act(async () => {
			jest.advanceTimersByTime(1000);
		});
		expect(await screen.findByText(SCANNER_ENRICH_REVIEW_TITLE)).toBeInTheDocument();
		await act(async () => {
			jest.advanceTimersByTime(3000);
		});
		expect(polls).toBe(1);
	});

	it("keeps the running panel and polls again after a network failure", async () => {
		jest.useFakeTimers();
		let polls = 0;
		routes[`GET ${BASE}`] = () => ({ run: run() });
		routes[`GET ${BASE}/enrich%3Aabc`] = () => {
			polls += 1;
			return polls === 1 ? NETWORK_DOWN : { run: run({ status: "succeeded", diff: "--- a\n+++ b\n", steps: [] }) };
		};
		renderSheet();
		expect(await screen.findByRole("button", { name: SCANNER_ENRICH_IN_PROGRESS })).toBeDisabled();
		await act(async () => {
			jest.advanceTimersByTime(1000);
		});
		expect(screen.getByRole("button", { name: SCANNER_ENRICH_IN_PROGRESS })).toBeDisabled();
		expect(mockToast.error).not.toHaveBeenCalled();
		await act(async () => {
			jest.advanceTimersByTime(2000);
		});
		expect(await screen.findByText(SCANNER_ENRICH_REVIEW_TITLE)).toBeInTheDocument();
		expect(polls).toBe(2);
	});

	it("clears the panel when the server no longer has the run", async () => {
		jest.useFakeTimers();
		routes[`GET ${BASE}`] = () => ({ run: run() });
		routes[`GET ${BASE}/enrich%3Aabc`] = () => new NotFound(SCANNER_ENRICH_RUN_NOT_FOUND);
		renderSheet();
		expect(await screen.findByRole("button", { name: SCANNER_ENRICH_IN_PROGRESS })).toBeDisabled();
		await act(async () => {
			jest.advanceTimersByTime(1000);
		});
		expect(await screen.findByRole("button", { name: SCANNER_ENRICH })).toBeEnabled();
		expect(mockToast.error).toHaveBeenCalledWith(SCANNER_ENRICH_RUN_NOT_FOUND);
	});

	it("discards a finished run", async () => {
		let deleted = false;
		routes[`GET ${BASE}`] = () => ({ run: run({ status: "cancelled" }) });
		routes[`DELETE ${BASE}/enrich%3Aabc`] = () => {
			deleted = true;
			return { ok: true };
		};
		renderSheet();
		fireEvent.click(await screen.findByRole("button", { name: SCANNER_ENRICH_DISCARD }));
		await waitFor(() => expect(deleted).toBe(true));
		await waitFor(() => expect(screen.queryByRole("button", { name: SCANNER_ENRICH_DISCARD })).not.toBeInTheDocument());
	});

	it("does not show a run started for a finding that is no longer selected", async () => {
		let respond!: (body: unknown) => void;
		routes[`POST ${BASE}`] = () => new Promise((resolve) => (respond = resolve));
		const view = render(sheet());
		await enrichReady();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH }));
		await screen.findByText(SCANNER_ENRICH_KEY_FROM_VAULT("ANTHROPIC_API_KEY"));
		fireEvent.click(screen.getByRole("button", { name: "Generate fix with Anthropic" }));
		await waitFor(() => expect(respond).toBeDefined());
		view.rerender(sheet({ finding: other, alertNumber: 3 }));
		await act(async () => respond({ run: run() }));
		expect(screen.queryByText(SCANNER_ENRICH_RUNNING_TITLE(SCANNER_ENRICH_MODEL_DEFAULT))).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: SCANNER_ENRICH })).toBeEnabled();
	});

	it("closes the Enrich dialog when another finding is selected", async () => {
		const view = render(sheet());
		await enrichReady();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH }));
		expect(await screen.findByText(SCANNER_ENRICH_DIALOG_TITLE)).toBeInTheDocument();
		view.rerender(sheet({ finding: other, alertNumber: 3 }));
		await waitFor(() => expect(screen.queryByText(SCANNER_ENRICH_DIALOG_TITLE)).not.toBeInTheDocument());
	});

	it("does not reopen the Enrich dialog with the sheet", async () => {
		const view = render(sheet());
		await enrichReady();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH }));
		expect(await screen.findByText(SCANNER_ENRICH_DIALOG_TITLE)).toBeInTheDocument();
		view.rerender(sheet({ open: false }));
		view.rerender(sheet({ finding: other, alertNumber: 3 }));
		await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining("alertNumber=3"), expect.anything()));
		expect(screen.queryByText(SCANNER_ENRICH_DIALOG_TITLE)).not.toBeInTheDocument();
	});
});

describe("ScannerFindingSheet Enrich gating", () => {
	const scanActions = () => ({
		enrich: screen.queryByRole("button", { name: SCANNER_ENRICH }),
		retry: screen.queryByRole("button", { name: RETRY }),
		cancel: screen.queryByRole("button", { name: CANCEL }),
	});

	it("hides Enrich, Retry and Cancel when the scanner lacks the enrich capability", async () => {
		routes[`GET ${BASE}`] = () => ({ run: run({ status: "failed", failure: "error", steps: [] }) });
		const view = renderSheet({ capabilities: { enrich: false } });
		expect(await screen.findByRole("button", { name: SCANNER_ENRICH_DISCARD })).toBeInTheDocument();
		expect(scanActions()).toEqual({ enrich: null, retry: null, cancel: null });
		view.unmount();

		routes[`GET ${BASE}`] = () => ({ run: run() });
		renderSheet({ capabilities: {} });
		expect(await screen.findByText(SCANNER_ENRICH_RUNNING_TITLE(SCANNER_ENRICH_MODEL_DEFAULT))).toBeInTheDocument();
		expect(scanActions()).toEqual({ enrich: null, retry: null, cancel: null });
	});

	it("hides Enrich, Retry and Cancel when the user lacks scan access", async () => {
		mockDeniedAccess = ["scanner.scan"];
		routes[`GET ${BASE}`] = () => ({ run: run({ status: "failed", failure: "error", steps: [] }) });
		const view = renderSheet();
		expect(await screen.findByText(SCANNER_ENRICH_FAILED_ERROR)).toBeInTheDocument();
		expect(scanActions()).toEqual({ enrich: null, retry: null, cancel: null });
		expect(screen.queryByRole("button", { name: SCANNER_ENRICH_DISCARD })).not.toBeInTheDocument();
		view.unmount();

		routes[`GET ${BASE}`] = () => ({ run: run() });
		renderSheet();
		expect(await screen.findByText(SCANNER_ENRICH_RUNNING_TITLE(SCANNER_ENRICH_MODEL_DEFAULT))).toBeInTheDocument();
		expect(scanActions()).toEqual({ enrich: null, retry: null, cancel: null });
	});

	it("shows them with the capability and scan access", async () => {
		routes[`GET ${BASE}`] = () => ({ run: run({ status: "failed", failure: "error", steps: [] }) });
		const view = renderSheet();
		expect(await screen.findByRole("button", { name: RETRY })).toBeInTheDocument();
		expect(scanActions().enrich).toBeInTheDocument();
		view.unmount();

		routes[`GET ${BASE}`] = () => ({ run: run() });
		renderSheet();
		expect(await screen.findByRole("button", { name: CANCEL })).toBeInTheDocument();
	});
});
