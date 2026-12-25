"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react";
import { toast } from "sonner";
import {
	useScannerForgeRun,
	type ScannerForgeInFlight,
} from "@/components/(playground)/scanner/scanner-forge-panel";
import type { ScannerForgeDefaults } from "@/components/(playground)/scanner/scanner-forge-params-dialog";
import {
	forgeCheckBadge,
	type ScannerForgeBadgeProps,
} from "@/components/(playground)/scanner/scanner-forge-skill-view";
import getMessage from "@/constants/messages";
import { getRequestHeaders } from "@/utils/api";
import type { ScannerForgeSchema } from "@/lib/platform/connectors/scanner/cli-schema";
import { FORGE_DEFAULT_FILE_NAME } from "@/lib/platform/connectors/scanner/forge-params";
import {
	buildScannerForgeArgv,
	forgeCommandPreview,
} from "@/lib/platform/connectors/scanner/trustabl/forge-argv";
import {
	FALLBACK_FORGE_POLICIES,
	forgePoliciesFromJob,
	latestScanJobForRepo,
} from "@/lib/platform/connectors/scanner/trustabl/forge-policies";
import { scannerJobRepoKey, type ScannerRepoGroup } from "@/lib/platform/connectors/scanner/job-repos";
import type {
	ScannerForgeRun,
	ScannerForgeRunInput,
	ScannerJob,
	ScannerRuntimeInfo,
} from "@/lib/platform/connectors/scanner/types";

export type ScannerView = "analyzer" | "forge";

/** How often to re-read a forge run that is still going on the server. */
export const FORGE_REFRESH_MS = 3000;

export type UseScannerForgeOptions = {
	/** The selected connector; Forge state is keyed by it. */
	scannerId?: string;
	/** The selected connector's type. The command preview is built only for its own CLI. */
	connectorType?: string;
	/** Whether the selected connector supports Forge. */
	enabled: boolean;
	jobs: ScannerJob[];
	forgeRuns: ScannerForgeRun[];
	selectedRepo?: ScannerRepoGroup;
	defaultTarget: string;
	/** Read after awaits so a run finishing on another connector does not move the page. */
	connectorIdRef: MutableRefObject<string>;
	repoKeyRef: MutableRefObject<string>;
	onSelectRepo: (repoKey: string) => void;
	/** Re-reads the connectors; `quiet` keeps the current view on screen. */
	reload: (options?: { quiet?: boolean }) => Promise<void>;
	/** Changes whenever a reload lands, so the poll timer is re-armed. */
	refreshKey?: unknown;
};

export function useScannerForge({
	scannerId,
	connectorType,
	enabled,
	jobs,
	forgeRuns,
	selectedRepo,
	defaultTarget,
	connectorIdRef,
	repoKeyRef,
	onSelectRepo,
	reload,
	refreshKey,
}: UseScannerForgeOptions) {
	const [view, setView] = useState<ScannerView>("analyzer");
	const [forgeParamsOpen, setForgeParamsOpen] = useState(false);
	// Keyed by connector id, so a run in flight stays with the connector it started on.
	const [forgingByConnector, setForgingByConnector] = useState<Record<string, ScannerForgeInFlight>>({});
	const [forgeRunId, setForgeRunId] = useState("");
	const [forgeSchema, setForgeSchema] = useState<ScannerForgeSchema | undefined>();
	// Unset while the runtime is still being probed or the probe failed, so Forge stays usable.
	const [forgeBlockedReason, setForgeBlockedReason] = useState<string | undefined>();
	const forgeAbortRef = useRef(new Map<string, AbortController>());

	const handleRuntimeChange = useCallback((runtime: ScannerRuntimeInfo | null) => {
		setForgeSchema(runtime?.forge);
		const messages = getMessage();
		setForgeBlockedReason(
			!runtime
				? undefined
				: !runtime.installed
					? messages.SCANNER_FORGE_RUNTIME_MISSING_HINT
					: !runtime.forge
						? messages.SCANNER_FORGE_UNSUPPORTED
						: undefined
		);
	}, []);
	// A new probe, or the panel going away, means the runtime is unknown again.
	const handleProbeStart = useCallback(() => setForgeBlockedReason(undefined), []);

	const repoForgeRuns = useMemo(
		() =>
			selectedRepo
				? forgeRuns.filter((run) => scannerJobRepoKey(run) === selectedRepo.repoKey)
				: [],
		[forgeRuns, selectedRepo]
	);
	const selectedForgeRun = useMemo(
		() => repoForgeRuns.find((run) => run.id === forgeRunId) || repoForgeRuns[0],
		[forgeRunId, repoForgeRuns]
	);
	const forgeRun = useScannerForgeRun(scannerId, selectedForgeRun);
	const forgePrefill = useMemo(() => {
		const job = selectedRepo?.target ? latestScanJobForRepo(jobs, selectedRepo.target) : undefined;
		const accepted = forgeSchema?.policies.length ? forgeSchema.policies : FALLBACK_FORGE_POLICIES;
		const policies = forgePoliciesFromJob(job, accepted);
		return job && policies.length ? { job, policies } : undefined;
	}, [forgeSchema, jobs, selectedRepo?.target]);
	const forgeDefaults = useMemo<ScannerForgeDefaults>(
		() => ({
			target: selectedRepo?.target || defaultTarget,
			fileName: FORGE_DEFAULT_FILE_NAME,
			rulesRef: "",
			policies: forgePrefill?.policies || [],
			extras: {},
		}),
		[defaultTarget, forgePrefill?.policies, selectedRepo?.target]
	);
	const forging = scannerId ? forgingByConnector[scannerId] : undefined;
	const forgeBadge: ScannerForgeBadgeProps | undefined =
		forging || selectedForgeRun?.status === "running"
			? { status: "running" }
			: selectedForgeRun && selectedForgeRun.status !== "succeeded"
				? { status: "failed" }
				: forgeCheckBadge(forgeRun.check, Boolean(forgeRun.detail?.content));

	const forgeRunPending = !forging && selectedForgeRun?.status === "running";
	useEffect(() => {
		if (!forgeRunPending) return;
		const timer = window.setTimeout(() => void reload({ quiet: true }), FORGE_REFRESH_MS);
		return () => window.clearTimeout(timer);
	}, [forgeRunPending, reload, refreshKey]);

	const runForge = async (input: ScannerForgeRunInput = {}) => {
		if (!scannerId || forging) return;
		const messages = getMessage();
		const payload: ScannerForgeRunInput = { ...input };
		if (!payload.target && selectedRepo?.target) payload.target = selectedRepo.target;
		if (!payload.policies?.length) {
			if (!forgePrefill) {
				setForgeParamsOpen(true);
				return;
			}
			payload.policies = forgePrefill.policies;
			payload.sourceJobId = forgePrefill.job.id;
		}
		const policies = payload.policies || [];
		const sourceJob = payload.sourceJobId
			? jobs.find((job) => job.id === payload.sourceJobId)
			: undefined;
		const startedOn = scannerId;
		const controller = new AbortController();
		forgeAbortRef.current.set(startedOn, controller);
		setForgeParamsOpen(false);
		setView("forge");
		const inFlight: ScannerForgeInFlight = {
			startedAt: Date.now(),
			policies,
			policySource: sourceJob
				? { kind: "scan", jobId: sourceJob.id, scannedAt: sourceJob.startedAt }
				: { kind: "manual" },
			rulesRef: payload.rulesRef,
			// The argv builder is specific to one CLI; another connector type shows no preview.
			command:
				connectorType === "trustabl"
					? forgeCommandPreview(
							buildScannerForgeArgv(
								{
									policies,
									rulesRef: payload.rulesRef,
									fileName: payload.fileName || FORGE_DEFAULT_FILE_NAME,
									extras: payload.extras,
								},
								forgeSchema
							)
						)
					: "",
		};
		setForgingByConnector((current) => ({ ...current, [startedOn]: inFlight }));
		try {
			const response = await fetch(`/api/scanners/${encodeURIComponent(scannerId)}/forge`, {
				method: "POST",
				headers: getRequestHeaders({ "Content-Type": "application/json" }),
				body: JSON.stringify(payload),
				signal: controller.signal,
			});
			const body = await response.json().catch(() => null);
			// Failures the server recorded come back with their run; select it like a finished one.
			const run = body?.run as ScannerForgeRun | undefined;
			if (run?.id && connectorIdRef.current === startedOn) {
				setForgeRunId(run.id);
				if (run.target) {
					// Set the ref too: the reload below must not wait for a render to see it.
					repoKeyRef.current = scannerJobRepoKey(run);
					onSelectRepo(repoKeyRef.current);
				}
			}
			if (!response.ok) {
				throw new Error(typeof body === "string" ? body : body?.err || messages.SCANNER_FORGE_FAILED);
			}
			if (run?.status === "succeeded") toast.success(messages.SCANNER_FORGE_DONE, { id: "scanner-forge" });
			else toast.error(run?.error || messages.SCANNER_FORGE_FAILED, { id: "scanner-forge" });
		} catch (error) {
			if (controller.signal.aborted) {
				// The run keeps going on the server as the newest one; unpin the previous run to follow it.
				if (connectorIdRef.current === startedOn) setForgeRunId("");
				toast.info(messages.SCANNER_FORGE_CANCELLED, { id: "scanner-forge" });
			} else {
				toast.error(error instanceof Error ? error.message : messages.SCANNER_FORGE_FAILED, {
					id: "scanner-forge",
				});
			}
		} finally {
			if (forgeAbortRef.current.get(startedOn) === controller) forgeAbortRef.current.delete(startedOn);
			setForgingByConnector(({ [startedOn]: _done, ...rest }) => rest);
			await reload({ quiet: true });
		}
	};

	const cancelForge = () => {
		if (scannerId) forgeAbortRef.current.get(scannerId)?.abort();
	};

	const regenerateForge = (run: ScannerForgeRun) => {
		void runForge({
			target: run.target,
			policies: run.policies,
			rulesRef: run.rulesRef,
			fileName: run.fileName,
			extras: run.extras,
			sourceJobId: run.policySource.jobId,
		});
	};

	return {
		enabled,
		view,
		setView,
		forgeParamsOpen,
		setForgeParamsOpen,
		forgeRunId,
		setForgeRunId,
		forgeSchema,
		forgeBlockedReason,
		handleRuntimeChange,
		handleProbeStart,
		repoForgeRuns,
		selectedForgeRun,
		forgeRun,
		forgePrefill,
		forgeDefaults,
		forging,
		forgeBadge,
		runForge,
		cancelForge,
		regenerateForge,
	};
}

export type ScannerForgeState = ReturnType<typeof useScannerForge>;
