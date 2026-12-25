import { act, renderHook, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import {
	FORGE_REFRESH_MS,
	useScannerForge,
} from "@/components/(playground)/scanner/use-scanner-forge";
import { scannerJobRepoKey } from "@/lib/platform/connectors/scanner/job-repos";
import type { ScannerForgeRun, ScannerJob } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_FORGE_DONE, SCANNER_FORGE_FAILED } from "@/constants/messages/en";

jest.mock("sonner", () => ({
	toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn() },
}));

jest.mock("@/components/common/markdown", () => ({
	__esModule: true,
	default: () => null,
}));

jest.mock("@/utils/api", () => ({
	getRequestHeaders: (headers?: Record<string, string>) => headers || {},
}));

const TARGET = "https://github.com/anthropics/claude-agent-sdk-demos";
const OTHER_TARGET = "https://github.com/anthropics/other-repo";
const JOB: ScannerJob = {
	id: "job:1",
	status: "succeeded",
	target: TARGET,
	startedAt: "2026-11-09T10:45:45.000Z",
	findingCount: 3,
};
const RUN: ScannerForgeRun = {
	id: "forge:1",
	status: "succeeded",
	target: TARGET,
	policies: ["mcp"],
	policySource: { kind: "scan", jobId: JOB.id, scannedAt: JOB.startedAt },
	fileName: "SKILL.md",
	startedAt: "2026-11-10T11:32:08.000Z",
};

const fetchMock = jest.fn();
let postResponse: () => Promise<unknown>;

function json(body: unknown, ok = true) {
	return Promise.resolve({ ok, json: async () => body });
}

type Props = {
	forgeRuns?: ScannerForgeRun[];
	refreshKey?: unknown;
	connectorType?: string;
};

function setup(initial: Props = {}) {
	const reload = jest.fn(async () => {});
	const connectorIdRef = { current: "scanner:1" };
	const repoKeyRef = { current: scannerJobRepoKey({ target: TARGET }) };
	const onSelectRepo = jest.fn();
	const selectedRepo = {
		repoKey: repoKeyRef.current,
		label: "anthropics/claude-agent-sdk-demos",
		target: TARGET,
		jobs: [JOB],
	};
	const hook = renderHook(
		(props: Props) =>
			useScannerForge({
				scannerId: "scanner:1",
				connectorType: props.connectorType ?? "trustabl",
				enabled: true,
				jobs: [JOB],
				forgeRuns: props.forgeRuns || [],
				selectedRepo,
				defaultTarget: TARGET,
				connectorIdRef,
				repoKeyRef,
				onSelectRepo,
				reload,
				refreshKey: props.refreshKey,
			}),
		{ initialProps: initial }
	);
	return { ...hook, reload, repoKeyRef, onSelectRepo };
}

beforeEach(() => {
	jest.clearAllMocks();
	postResponse = () => json({ run: RUN });
	fetchMock.mockImplementation((url: string, init: RequestInit = {}) => {
		if (url === "/api/scanners/scanner%3A1/forge" && init.method === "POST") return postResponse();
		if (url.endsWith("/check")) return json({ check: { status: "current", message: "ok", checkedAt: "x" } });
		if (url.includes("/forge/")) return json({ run: { ...RUN, content: "# skill" } });
		return json({});
	});
	global.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(() => {
	jest.useRealTimers();
});

describe("useScannerForge", () => {
	it("starts a run, shows it in flight, then selects the finished run and reloads", async () => {
		const { result, reload } = setup();
		let release: (value: unknown) => void = () => {};
		postResponse = () => new Promise((resolve) => (release = resolve));

		let started!: Promise<void>;
		act(() => {
			started = result.current.runForge({ policies: ["mcp"], sourceJobId: JOB.id });
		});

		await waitFor(() => expect(result.current.forging).toBeDefined());
		expect(result.current.view).toBe("forge");
		expect(result.current.forging?.policies).toEqual(["mcp"]);
		expect(result.current.forging?.policySource).toEqual({
			kind: "scan",
			jobId: JOB.id,
			scannedAt: JOB.startedAt,
		});
		const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
		expect(JSON.parse(post[1].body)).toMatchObject({ target: TARGET, policies: ["mcp"] });

		await act(async () => {
			release({ ok: true, json: async () => ({ run: RUN }) });
			await started;
		});

		expect(result.current.forging).toBeUndefined();
		expect(result.current.forgeRunId).toBe(RUN.id);
		expect(toast.success).toHaveBeenCalledWith(SCANNER_FORGE_DONE, { id: "scanner-forge" });
		expect(reload).toHaveBeenCalledWith({ quiet: true });
	});

	it("previews the CLI command while a run is in flight for its own connector type", async () => {
		const { result } = setup();
		postResponse = () => new Promise(() => {});

		act(() => {
			void result.current.runForge({ policies: ["mcp"], sourceJobId: JOB.id });
		});

		await waitFor(() => expect(result.current.forging).toBeDefined());
		expect(result.current.forging?.command).toContain("forge");
		expect(result.current.forging?.command).toContain("mcp");
	});

	it("shows no command preview for another connector type", async () => {
		const { result } = setup({ connectorType: "other-scanner" });
		postResponse = () => new Promise(() => {});

		act(() => {
			void result.current.runForge({ policies: ["mcp"], sourceJobId: JOB.id });
		});

		await waitFor(() => expect(result.current.forging).toBeDefined());
		expect(result.current.forging?.command).toBe("");
	});

	it("opens the params dialog instead of running when no policies are known", async () => {
		const { result } = setup();
		// The fixture job has no report, so nothing can be prefilled.
		await act(async () => {
			await result.current.runForge();
		});
		expect(result.current.forgeParamsOpen).toBe(true);
		expect(fetchMock).not.toHaveBeenCalledWith(
			expect.stringContaining("/forge"),
			expect.objectContaining({ method: "POST" })
		);
	});

	it("polls a run still going on the server until it finishes", async () => {
		jest.useFakeTimers();
		const running = { ...RUN, status: "running" as const };
		const { rerender, reload } = setup({ forgeRuns: [running], refreshKey: 1 });

		await act(async () => {
			jest.advanceTimersByTime(FORGE_REFRESH_MS);
		});
		expect(reload).toHaveBeenCalledTimes(1);
		expect(reload).toHaveBeenLastCalledWith({ quiet: true });

		// A reload that still reports it running re-arms the timer.
		rerender({ forgeRuns: [running], refreshKey: 2 });
		await act(async () => {
			jest.advanceTimersByTime(FORGE_REFRESH_MS);
		});
		expect(reload).toHaveBeenCalledTimes(2);

		// Once it has finished the polling stops.
		rerender({ forgeRuns: [RUN], refreshKey: 3 });
		await act(async () => {
			jest.advanceTimersByTime(FORGE_REFRESH_MS * 3);
		});
		expect(reload).toHaveBeenCalledTimes(2);
	});

	it("selects the failed run the server recorded and follows its repository", async () => {
		const failed: ScannerForgeRun = {
			...RUN,
			id: "forge:failed",
			status: "failed",
			target: OTHER_TARGET,
			error: "Trustabl exited with 1",
		};
		postResponse = () => json({ err: "Forge run failed", run: failed }, false);
		const { result, reload, repoKeyRef, onSelectRepo } = setup();

		await act(async () => {
			await result.current.runForge({ policies: ["mcp"] });
		});

		expect(result.current.forgeRunId).toBe("forge:failed");
		expect(repoKeyRef.current).toBe(scannerJobRepoKey(failed));
		expect(onSelectRepo).toHaveBeenCalledWith(scannerJobRepoKey(failed));
		expect(toast.error).toHaveBeenCalledWith("Forge run failed", { id: "scanner-forge" });
		expect(result.current.forging).toBeUndefined();
		expect(reload).toHaveBeenCalledWith({ quiet: true });
	});

	it("falls back to the generic message when the failure carries no body", async () => {
		postResponse = () => Promise.resolve({ ok: false, json: async () => { throw new Error("bad json"); } });
		const { result } = setup();

		await act(async () => {
			await result.current.runForge({ policies: ["mcp"] });
		});

		expect(toast.error).toHaveBeenCalledWith(SCANNER_FORGE_FAILED, { id: "scanner-forge" });
		expect(result.current.forgeRunId).toBe("");
	});
});
