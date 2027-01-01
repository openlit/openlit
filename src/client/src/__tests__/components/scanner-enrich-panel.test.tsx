import { fireEvent, render, screen } from "@testing-library/react";
import ScannerEnrichPanel from "@/components/(playground)/scanner/scanner-enrich-panel";
import type { ScannerEnrichRun, ScannerFinding } from "@/lib/platform/connectors/scanner/types";
import {
	RETRY,
	SCANNER_ENRICH_ATTEMPT,
	SCANNER_ENRICH_CANCELLED,
	SCANNER_ENRICH_CANCELLED_TITLE,
	SCANNER_ENRICH_COPY_DIFF,
	SCANNER_ENRICH_DIFF_COPIED,
	SCANNER_ENRICH_DISCARD,
	SCANNER_ENRICH_FAILED_PROVIDER,
	SCANNER_ENRICH_FAILED_STILL_DETECTED,
	SCANNER_ENRICH_HIDE_LOG,
	SCANNER_ENRICH_LOG_EMPTY,
	SCANNER_ENRICH_NOT_RECHECKED,
	SCANNER_ENRICH_RESOLVED_BADGE,
	SCANNER_ENRICH_REVIEW_TITLE,
	SCANNER_ENRICH_RUNNING_TITLE,
	SCANNER_ENRICH_STEP_CLONE,
	SCANNER_ENRICH_COPY_FAILED,
	SCANNER_ENRICH_STEP_DIFF,
	SCANNER_ENRICH_STEP_ENRICH,
	SCANNER_ENRICH_STEP_STATUS_DONE,
	SCANNER_ENRICH_STEP_STATUS_FAILED,
	SCANNER_ENRICH_STEP_STATUS_PENDING,
	SCANNER_ENRICH_STEP_STATUS_RUNNING,
	SCANNER_ENRICH_STEP_STATUS_SKIPPED,
	SCANNER_ENRICH_STEP_RECHECK,
	SCANNER_ENRICH_STILL_DETECTED,
	SCANNER_ENRICH_VIEW_LOG,
	SCANNER_ENRICH_VIEW_PARTIAL_DIFF,
	SCANNER_ENRICH_MODEL_DEFAULT,
	CANCEL,
} from "@/constants/messages/en";

const mockCopy = jest.fn();
jest.mock("copy-to-clipboard", () => ({ __esModule: true, default: (...a: unknown[]) => mockCopy(...a) }));

const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a) } }));

const finding: ScannerFinding = {
	id: "f4",
	ruleId: "CSDK-101",
	severity: "high",
	path: "agent/agent.py",
	line: 4,
	endLine: 9,
	title: "Claude subagent is granted the Bash tool",
};

const REMOVED = '-        tools=["Glob", "Read", "Bash", "Write"],';
// Diff lines keep their indentation, so match them without whitespace collapsing.
const EXACT = { normalizer: (text: string) => text };

const DIFF = [
	"--- a/agent/agent.py",
	"+++ b/agent/agent.py",
	"@@ -4,5 +4,5 @@",
	'     "data-analyst": AgentDefinition(',
	'-        tools=["Glob", "Read", "Bash", "Write"],',
	'+        tools=["Glob", "Read", "Write"],',
	'         prompt="You analyse data.",',
	"",
].join("\n");

function baseRun(overrides: Partial<ScannerEnrichRun> = {}): ScannerEnrichRun {
	return {
		id: "enrich:1",
		status: "running",
		jobId: "job:1",
		alertNumber: 4,
		findingKey: "CSDK-101|agent/agent.py||",
		ruleId: "CSDK-101",
		path: "agent/agent.py",
		line: 4,
		endLine: 9,
		target: "https://github.com/acme/agents",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		attempts: 2,
		attempt: 1,
		recheck: true,
		steps: [
			{ key: "clone", status: "done", detail: "main @ 826b268", durationMs: 2100 },
			{ key: "enrich", status: "running", detail: "anthropic · claude-sonnet-4-5 · agent/agent.py:4-9" },
			{ key: "recheck", status: "pending" },
			{ key: "diff", status: "pending" },
		],
		log: ["$ trustabl enrich --input finding-4.json --repo repo --apply --diff", "enriching 1/1 findings (grouped by file)"],
		startedAt: new Date().toISOString(),
		...overrides,
	};
}

function renderPanel(run: ScannerEnrichRun) {
	const handlers = { canEnrich: true, onCancel: jest.fn(), onDiscard: jest.fn(), onRetry: jest.fn() };
	render(<ScannerEnrichPanel run={run} finding={finding} {...handlers} />);
	return handlers;
}

beforeEach(() => {
	jest.clearAllMocks();
	mockCopy.mockReturnValue(true);
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
});

describe("ScannerEnrichPanel", () => {
	it("shows the running steps, attempt and Cancel", () => {
		const { onCancel } = renderPanel(baseRun());
		expect(screen.getByText(SCANNER_ENRICH_RUNNING_TITLE("claude-sonnet-4-5"))).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_ATTEMPT(1, 2), { exact: false })).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_STEP_CLONE)).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_STEP_ENRICH(4))).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_STEP_RECHECK("CSDK-101"))).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_STEP_DIFF)).toBeInTheDocument();
		expect(screen.getByText("main @ 826b268 · 2.1s")).toBeInTheDocument();
		expect(screen.getByText("enriching 1/1 findings (grouped by file)")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: CANCEL }));
		expect(onCancel).toHaveBeenCalled();
	});

	it("names the provider default model when none was picked", () => {
		renderPanel(baseRun({ model: undefined }));
		expect(screen.getByText(SCANNER_ENRICH_RUNNING_TITLE(SCANNER_ENRICH_MODEL_DEFAULT))).toBeInTheDocument();
		expect(screen.getByText("Generating fix · Provider default")).toBeInTheDocument();
	});

	it("shows the diff for review with the re-check badge and actions", async () => {
		const { onDiscard, onRetry } = renderPanel(
			baseRun({
				status: "succeeded",
				explanation: "Removed Bash from the data-analyst tools.",
				diff: DIFF,
				additions: 1,
				deletions: 1,
				resolved: true,
				newFindings: 0,
				durationMs: 21000,
				steps: [
					{ key: "clone", status: "done" },
					{ key: "enrich", status: "done" },
					{ key: "recheck", status: "done", detail: "resolved" },
					{ key: "diff", status: "done" },
				],
			})
		);
		expect(screen.getByText(SCANNER_ENRICH_REVIEW_TITLE)).toBeInTheDocument();
		expect(screen.getByText(/^claude-sonnet-4-5 · 21s$/)).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_RESOLVED_BADGE("CSDK-101", 0))).toBeInTheDocument();
		expect(screen.getByText("CSDK-101 resolved · 0 new findings")).toBeInTheDocument();
		expect(screen.getByText("Removed Bash from the data-analyst tools.")).toBeInTheDocument();
		expect(screen.getByText("+1")).toBeInTheDocument();
		expect(screen.getByText("−1")).toBeInTheDocument();
		expect(screen.getByText(REMOVED, EXACT)).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_COPY_DIFF }));
		expect(mockCopy).toHaveBeenCalledWith(DIFF);
		expect(mockToast.success).toHaveBeenCalledWith(SCANNER_ENRICH_DIFF_COPIED);

		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_DISCARD }));
		expect(onDiscard).toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: RETRY }));
		expect(onRetry).toHaveBeenCalled();
	});

	it("styles the log box with the finding sheet theme tokens", () => {
		renderPanel(baseRun());
		const box = screen.getByText(/enriching 1\/1 findings/).closest("pre");
		expect(box).toHaveClass("bg-stone-50", "text-stone-800", "dark:bg-stone-900", "dark:text-stone-200");
		expect(box).not.toHaveClass("bg-stone-950");
	});

	it("keeps the empty log message readable on the light log box", () => {
		renderPanel(baseRun({ log: [] }));
		const empty = screen.getByText(SCANNER_ENRICH_LOG_EMPTY);
		expect(empty).toHaveClass("text-stone-500", "dark:text-stone-400");
		expect(empty).not.toHaveClass("text-stone-400");
	});

	it("says when the fix was not re-checked", () => {
		renderPanel(baseRun({ status: "succeeded", recheck: false, diff: DIFF, additions: 1, deletions: 1 }));
		expect(screen.getByText(SCANNER_ENRICH_NOT_RECHECKED)).toBeInTheDocument();
	});

	it("explains a failed re-check with the log and the partial diff", () => {
		const { onRetry } = renderPanel(
			baseRun({
				status: "failed",
				failure: "still-detected",
				attempt: 2,
				error: SCANNER_ENRICH_STILL_DETECTED("CSDK-101", 2),
				explanation: "Reworded the description but left Bash in the tools list.",
				partialDiff: DIFF,
				steps: [
					{ key: "clone", status: "done" },
					{ key: "enrich", status: "done" },
					{ key: "recheck", status: "failed", detail: "still detected at agent/agent.py:4-9" },
					{ key: "diff", status: "skipped" },
				],
			})
		);
		expect(screen.getByText(SCANNER_ENRICH_FAILED_STILL_DETECTED("CSDK-101", 2))).toBeInTheDocument();
		expect(screen.getByText("Reworded the description but left Bash in the tools list.")).toBeInTheDocument();
		expect(screen.queryByText(SCANNER_ENRICH_STILL_DETECTED("CSDK-101", 2))).not.toBeInTheDocument();
		expect(screen.getByText("still detected at agent/agent.py:4-9")).toBeInTheDocument();
		expect(screen.queryByText("enriching 1/1 findings (grouped by file)")).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_VIEW_LOG }));
		expect(screen.getByText("enriching 1/1 findings (grouped by file)")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: SCANNER_ENRICH_HIDE_LOG })).toBeInTheDocument();
		expect(screen.queryByText(REMOVED, EXACT)).not.toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_VIEW_PARTIAL_DIFF }));
		expect(screen.getByText(REMOVED, EXACT)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: RETRY }));
		expect(onRetry).toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: CANCEL })).not.toBeInTheDocument();
	});

	it("titles a provider failure and shows its message", () => {
		renderPanel(
			baseRun({
				status: "failed",
				failure: "provider",
				error: "claude api: 401 Unauthorized",
				steps: [
					{ key: "clone", status: "done" },
					{ key: "enrich", status: "failed" },
					{ key: "recheck", status: "skipped" },
					{ key: "diff", status: "skipped" },
				],
			})
		);
		expect(screen.getByText(SCANNER_ENRICH_FAILED_PROVIDER)).toBeInTheDocument();
		expect(screen.getByText("claude api: 401 Unauthorized")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: SCANNER_ENRICH_VIEW_PARTIAL_DIFF })).not.toBeInTheDocument();
	});

	it("shows a cancelled run with Retry and Discard", () => {
		const { onDiscard } = renderPanel(baseRun({ status: "cancelled", error: SCANNER_ENRICH_CANCELLED }));
		expect(screen.getByText(SCANNER_ENRICH_CANCELLED_TITLE)).toBeInTheDocument();
		expect(screen.getByText(SCANNER_ENRICH_CANCELLED)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: RETRY })).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_DISCARD }));
		expect(onDiscard).toHaveBeenCalled();
	});

	it("gives ghost buttons a readable dark-mode colour", () => {
		renderPanel(
			baseRun({
				status: "failed",
				failure: "provider",
				error: "boom",
				steps: [{ key: "clone", status: "failed" }],
			})
		);
		for (const name of [SCANNER_ENRICH_DISCARD, SCANNER_ENRICH_VIEW_LOG]) {
			const button = screen.getByRole("button", { name });
			expect(button).toHaveClass("text-stone-700", "dark:text-stone-200", "dark:hover:text-stone-50");
		}
	});

	it("copies the diff without the async clipboard API", () => {
		renderPanel(baseRun({ status: "succeeded", diff: DIFF, additions: 1, deletions: 1 }));
		expect(navigator.clipboard).toBeUndefined();
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_COPY_DIFF }));
		expect(mockCopy).toHaveBeenCalledWith(DIFF);
		expect(mockToast.success).toHaveBeenCalledWith(SCANNER_ENRICH_DIFF_COPIED);
		expect(mockToast.error).not.toHaveBeenCalled();
	});

	it("reports a failed copy", () => {
		mockCopy.mockReturnValue(false);
		renderPanel(baseRun({ status: "succeeded", diff: DIFF, additions: 1, deletions: 1 }));
		fireEvent.click(screen.getByRole("button", { name: SCANNER_ENRICH_COPY_DIFF }));
		expect(mockToast.error).toHaveBeenCalledWith(SCANNER_ENRICH_COPY_FAILED);
		expect(mockToast.success).not.toHaveBeenCalled();
	});

	it("names each step's status for screen readers", () => {
		renderPanel(
			baseRun({
				status: "failed",
				failure: "still-detected",
				steps: [
					{ key: "clone", status: "done" },
					{ key: "enrich", status: "running" },
					{ key: "recheck", status: "failed" },
					{ key: "diff", status: "skipped" },
				],
			})
		);
		const row = (title: string) => screen.getByText(title).closest("li") as HTMLElement;
		expect(row(SCANNER_ENRICH_STEP_CLONE)).toHaveTextContent(SCANNER_ENRICH_STEP_STATUS_DONE);
		expect(row(SCANNER_ENRICH_STEP_ENRICH(4))).toHaveTextContent(SCANNER_ENRICH_STEP_STATUS_RUNNING);
		expect(row(SCANNER_ENRICH_STEP_RECHECK("CSDK-101"))).toHaveTextContent(SCANNER_ENRICH_STEP_STATUS_FAILED);
		expect(row(SCANNER_ENRICH_STEP_DIFF)).toHaveTextContent(SCANNER_ENRICH_STEP_STATUS_SKIPPED);
		expect(screen.getByText(SCANNER_ENRICH_STEP_STATUS_DONE)).toHaveClass("sr-only");
	});

	it("announces a skipped step once", () => {
		renderPanel(baseRun({ status: "failed", failure: "provider", steps: [{ key: "diff", status: "skipped" }] }));
		const row = screen.getByText(SCANNER_ENRICH_STEP_DIFF).closest("li") as HTMLElement;
		expect(row.textContent?.match(/skipped/gi)).toHaveLength(1);
	});

	it("hides step icons from assistive technology", () => {
		renderPanel(baseRun());
		const row = screen.getByText(SCANNER_ENRICH_STEP_CLONE).closest("li") as HTMLElement;
		expect(row.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
	});

	it("names a pending step for screen readers", () => {
		renderPanel(baseRun());
		const recheck = screen.getByText(SCANNER_ENRICH_STEP_RECHECK("CSDK-101")).closest("li") as HTMLElement;
		expect(recheck).toHaveTextContent(SCANNER_ENRICH_STEP_STATUS_PENDING);
	});

	it("announces the run state", () => {
		renderPanel(baseRun());
		const header = screen.getByText(SCANNER_ENRICH_RUNNING_TITLE("claude-sonnet-4-5")).closest("[role='status']");
		expect(header).not.toBeNull();
		expect(header).toHaveAttribute("aria-live", "polite");
	});

	it("keeps the same live region when the run changes state", () => {
		const handlers = { canEnrich: true, onCancel: jest.fn(), onDiscard: jest.fn(), onRetry: jest.fn() };
		const { rerender } = render(<ScannerEnrichPanel run={baseRun()} finding={finding} {...handlers} />);
		const region = screen.getByRole("status");
		expect(region).toHaveTextContent(SCANNER_ENRICH_RUNNING_TITLE("claude-sonnet-4-5"));
		rerender(
			<ScannerEnrichPanel run={baseRun({ status: "succeeded", diff: DIFF })} finding={finding} {...handlers} />
		);
		expect(screen.getByRole("status")).toBe(region);
		expect(region).toHaveTextContent(SCANNER_ENRICH_REVIEW_TITLE);
		rerender(
			<ScannerEnrichPanel run={baseRun({ status: "cancelled" })} finding={finding} {...handlers} />
		);
		expect(screen.getByRole("status")).toBe(region);
		expect(region).toHaveTextContent(SCANNER_ENRICH_CANCELLED_TITLE);
	});
});
