"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Clock, Hammer, History, Loader2 } from "lucide-react";
import ScannerForgeSkillView, {
	ForgeBlockedTitle,
	ScannerForgeRunPicker,
} from "@/components/(playground)/scanner/scanner-forge-skill-view";
import { Button } from "@/components/ui/button";
import FeatureAccess from "@/components/rbac/feature-access";
import { Skeleton } from "@/components/ui/skeleton";
import getMessage from "@/constants/messages";
import { getRequestHeaders } from "@/utils/api";
import { formatBrowserDateTime } from "@/utils/date";
import type {
	ScannerForgeCheck,
	ScannerForgePolicySource,
	ScannerForgeRun,
} from "@/lib/platform/connectors/scanner/types";

export type ScannerForgeInFlight = {
	startedAt: number;
	policies: string[];
	policySource: ScannerForgePolicySource;
	rulesRef?: string;
	command: string;
};

export type ScannerForgeRunState = {
	detail?: ScannerForgeRun;
	check?: ScannerForgeCheck;
	loading: boolean;
	error?: string;
};

async function readJson<T>(response: Response, fallback: string): Promise<T> {
	const body = await response.json().catch(() => null);
	if (!response.ok) {
		const message = typeof body === "string" ? body : body?.err;
		throw new Error(message || fallback);
	}
	return body as T;
}

/** Loads a succeeded forge run's SKILL.md, then asks the CLI whether it is still current. */
export function useScannerForgeRun(connectorId?: string, run?: ScannerForgeRun): ScannerForgeRunState {
	const messages = getMessage();
	const [state, setState] = useState<ScannerForgeRunState>({ loading: false });
	const runId = run?.status === "succeeded" ? run.id : undefined;

	useEffect(() => {
		if (!connectorId || !runId) {
			setState({ loading: false });
			return;
		}
		const controller = new AbortController();
		const base = `/api/scanners/${encodeURIComponent(connectorId)}/forge/${encodeURIComponent(runId)}`;
		setState({ loading: true });
		void (async () => {
			try {
				const response = await fetch(base, { headers: getRequestHeaders(), signal: controller.signal });
				const { run: detail } = await readJson<{ run: ScannerForgeRun }>(
					response,
					messages.SCANNER_FORGE_LOAD_FAILED
				);
				if (controller.signal.aborted) return;
				setState({ detail, loading: false });
				// Older runs lose their SKILL.md once a newer one succeeds; nothing to check.
				if (!detail.content) return;
				const checkResponse = await fetch(`${base}/check`, {
					headers: getRequestHeaders(),
					signal: controller.signal,
				});
				const { check } = await readJson<{ check: ScannerForgeCheck }>(
					checkResponse,
					messages.SCANNER_FORGE_CHECK_FAILED
				);
				if (!controller.signal.aborted) setState({ detail, check, loading: false });
			} catch (error) {
				if (controller.signal.aborted) return;
				const message = error instanceof Error ? error.message : messages.SCANNER_FORGE_LOAD_FAILED;
				setState((current) =>
					current.detail
						? { ...current, check: { status: "error", message, checkedAt: new Date().toISOString() } }
						: { loading: false, error: message }
				);
			}
		})();
		return () => controller.abort();
	}, [connectorId, messages.SCANNER_FORGE_CHECK_FAILED, messages.SCANNER_FORGE_LOAD_FAILED, runId]);

	return state;
}

export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function policySourceLabel(source: ScannerForgePolicySource): string {
	const messages = getMessage();
	return source.kind === "analyzer" && source.scannedAt
		? messages.SCANNER_FORGE_POLICY_SOURCE_ANALYZER(formatBrowserDateTime(source.scannedAt))
		: messages.SCANNER_FORGE_POLICY_SOURCE_MANUAL;
}

function rulesLabel(rulesRef?: string): string {
	const messages = getMessage();
	return rulesRef ? messages.SCANNER_FORGE_RULES_PINNED(rulesRef) : messages.SCANNER_FORGE_RULES_LATEST;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="min-w-0">
			<p className="text-[10px] font-medium uppercase tracking-wide text-stone-500 dark:text-stone-400">{label}</p>
			<div className="mt-1 text-xs text-stone-900 dark:text-stone-100">{children}</div>
		</div>
	);
}

function forgingFromRun(run: ScannerForgeRun): ScannerForgeInFlight {
	return {
		startedAt: Date.parse(run.startedAt),
		policies: run.policies,
		policySource: run.policySource,
		rulesRef: run.rulesRef,
		command: run.command || "",
	};
}

function ForgeRunning({ forging, onCancel }: { forging: ScannerForgeInFlight; onCancel?: () => void }) {
	const messages = getMessage();
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, []);

	return (
		<div className="p-3">
			<section className="rounded-lg border border-stone-200 bg-white p-4 dark:border-stone-800 dark:bg-stone-950">
				<div className="flex items-start justify-between gap-3">
					<div className="flex min-w-0 items-start gap-3">
						<Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-sky-600 dark:text-sky-400" />
						<div className="min-w-0">
							<p className="text-sm font-semibold text-stone-950 dark:text-stone-50">
								{messages.SCANNER_FORGE_RUNNING_TITLE}
							</p>
							<p className="mt-0.5 text-xs text-muted-foreground">{messages.SCANNER_FORGE_RUNNING_BODY}</p>
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-3">
						<span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-stone-600 dark:text-stone-300">
							<Clock className="size-3.5" />
							{formatElapsed(now - forging.startedAt)}
						</span>
						{onCancel ? (
							<Button size="sm" variant="outline" className="h-8" onClick={onCancel}>
								{messages.CANCEL}
							</Button>
						) : null}
					</div>
				</div>
				<div className="mt-4 space-y-4 pl-7">
					<div className="grid gap-4 md:grid-cols-3">
						<Field label={messages.SCANNER_FORGE_POLICIES}>
							<div className="flex flex-wrap gap-1">
								{forging.policies.map((policy) => (
									<span
										key={policy}
										className="rounded border border-stone-200 px-1.5 py-0.5 font-mono text-[11px] dark:border-stone-700"
									>
										{policy}
									</span>
								))}
							</div>
						</Field>
						<Field label={messages.SCANNER_FORGE_POLICY_SOURCE}>
							<span className="inline-flex items-center gap-1">
								<History className="size-3.5 text-stone-500" />
								{policySourceLabel(forging.policySource)}
							</span>
						</Field>
						<Field label={messages.SCANNER_FORGE_RULES}>{rulesLabel(forging.rulesRef)}</Field>
					</div>
					{forging.command ? (
						<Field label={messages.SCANNER_FORGE_COMMAND}>
							<pre className="overflow-x-auto rounded-md border border-stone-200 bg-stone-50 px-3 py-2 font-mono text-xs dark:border-stone-800 dark:bg-stone-900">
								$ {forging.command}
							</pre>
						</Field>
					) : null}
				</div>
			</section>
		</div>
	);
}

function ForgeEmpty({
	prefillPolicies,
	onRunForge,
	blockedReason,
}: {
	prefillPolicies: string[];
	onRunForge: () => void;
	blockedReason?: string;
}) {
	const messages = getMessage();
	return (
		<div className="flex min-h-0 flex-1 items-center justify-center p-6">
			<section className="flex max-w-md flex-col items-center rounded-lg border border-dashed border-stone-300 px-8 py-6 text-center dark:border-stone-700">
				<div className="flex size-9 items-center justify-center rounded-md border border-teal-200 bg-teal-50 text-teal-700 dark:border-teal-900/70 dark:bg-teal-950/40 dark:text-teal-300">
					<Hammer className="size-4" />
				</div>
				<p className="mt-3 text-sm font-semibold text-stone-950 dark:text-stone-50">
					{messages.SCANNER_FORGE_EMPTY_TITLE}
				</p>
				<p className="mt-1 text-xs leading-5 text-stone-500 dark:text-stone-400">{messages.SCANNER_FORGE_EMPTY_BODY}</p>
				<FeatureAccess access="scanner.scan" hideWhenDenied>
					<ForgeBlockedTitle reason={blockedReason}>
						<Button
							size="sm"
							className="mt-4 h-8 gap-1.5"
							onClick={onRunForge}
							disabled={Boolean(blockedReason)}
							title={blockedReason}
						>
							<Hammer className="size-3.5" />
							{messages.SCANNER_FORGE_RUN}
						</Button>
					</ForgeBlockedTitle>
				</FeatureAccess>
				<p className="mt-3 text-[11px] text-muted-foreground">
					{prefillPolicies.length
						? messages.SCANNER_FORGE_EMPTY_USES(prefillPolicies.join(", "))
						: messages.SCANNER_FORGE_EMPTY_NO_SCAN}
				</p>
			</section>
		</div>
	);
}

function ForgeError({
	title,
	message,
	runs,
	selectedRun,
	onSelectRun,
	onRunForge,
	blockedReason,
}: {
	title: string;
	message?: string;
	runs: ScannerForgeRun[];
	selectedRun?: ScannerForgeRun;
	onSelectRun: (id: string) => void;
	onRunForge: () => void;
	blockedReason?: string;
}) {
	const messages = getMessage();
	return (
		<div className="space-y-3 p-3">
			{selectedRun ? (
				<div className="flex justify-end">
					<ScannerForgeRunPicker runs={runs} selectedRun={selectedRun} onSelectRun={onSelectRun} />
				</div>
			) : null}
			<div
				role="alert"
				className="flex items-start justify-between gap-3 rounded-lg border border-error/30 bg-error/5 p-4 dark:bg-error/10"
			>
				<div className="flex min-w-0 items-start gap-2">
					<AlertTriangle className="mt-0.5 size-4 shrink-0 text-error" />
					<div className="min-w-0">
						<p className="text-sm font-semibold text-error">{title}</p>
						{message ? (
							<p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">{message}</p>
						) : null}
					</div>
				</div>
				<FeatureAccess access="scanner.scan" hideWhenDenied>
					<ForgeBlockedTitle reason={blockedReason}>
						<Button
							size="sm"
							className="h-8 shrink-0 gap-1.5"
							onClick={onRunForge}
							disabled={Boolean(blockedReason)}
							title={blockedReason}
						>
							<Hammer className="size-3.5" />
							{messages.SCANNER_FORGE_RUN}
						</Button>
					</ForgeBlockedTitle>
				</FeatureAccess>
			</div>
		</div>
	);
}

function ForgeContentPruned({
	run,
	runs,
	onSelectRun,
	onRegenerate,
	blockedReason,
}: {
	run: ScannerForgeRun;
	runs: ScannerForgeRun[];
	onSelectRun: (id: string) => void;
	onRegenerate: (run: ScannerForgeRun) => void;
	blockedReason?: string;
}) {
	const messages = getMessage();
	return (
		<div className="space-y-3 p-3">
			<div className="flex justify-end">
				<ScannerForgeRunPicker runs={runs} selectedRun={run} onSelectRun={onSelectRun} />
			</div>
			<div className="flex items-start justify-between gap-3 rounded-lg border border-stone-200 bg-stone-50 p-4 dark:border-stone-800 dark:bg-stone-900">
				<div className="flex min-w-0 items-start gap-2">
					<History className="mt-0.5 size-4 shrink-0 text-stone-500" />
					<div className="min-w-0">
						<p className="text-sm font-semibold text-stone-900 dark:text-stone-100">
							{messages.SCANNER_FORGE_CONTENT_PRUNED_TITLE}
						</p>
						<p className="mt-1 text-xs text-muted-foreground">{messages.SCANNER_FORGE_CONTENT_PRUNED_BODY}</p>
					</div>
				</div>
				<FeatureAccess access="scanner.scan" hideWhenDenied>
					<ForgeBlockedTitle reason={blockedReason}>
						<Button
							size="sm"
							className="h-8 shrink-0 gap-1.5"
							onClick={() => onRegenerate(run)}
							disabled={Boolean(blockedReason)}
							title={blockedReason}
						>
							<Hammer className="size-3.5" />
							{messages.SCANNER_FORGE_REGENERATE}
						</Button>
					</ForgeBlockedTitle>
				</FeatureAccess>
			</div>
		</div>
	);
}

type ForgePanelState = "running" | "empty" | "failed" | "loading" | "pruned" | "ready";

function forgePanelState({
	forging,
	runs,
	selectedRun,
	detail,
	loadingDetail,
	loadError,
}: {
	forging?: ScannerForgeInFlight;
	runs: ScannerForgeRun[];
	selectedRun?: ScannerForgeRun;
	detail?: ScannerForgeRun;
	loadingDetail: boolean;
	loadError?: string;
}): ForgePanelState {
	if (forging) return "running";
	if (!runs.length || !selectedRun) return "empty";
	if (selectedRun.status === "running") return "running";
	if (selectedRun.status === "failed" || selectedRun.status === "runtime-missing" || loadError) return "failed";
	if (loadingDetail || detail?.id !== selectedRun.id) return "loading";
	if (!detail.content) return "pruned";
	return "ready";
}

export default function ScannerForgePanel({
	runs,
	selectedRun,
	onSelectRun,
	forging,
	onCancel,
	prefillPolicies,
	onRunForge,
	onRegenerate,
	forgeBlockedReason,
	detail,
	check,
	loadingDetail,
	loadError,
}: {
	runs: ScannerForgeRun[];
	selectedRun?: ScannerForgeRun;
	onSelectRun: (id: string) => void;
	forging?: ScannerForgeInFlight;
	onCancel: () => void;
	prefillPolicies: string[];
	onRunForge: () => void;
	onRegenerate: (run: ScannerForgeRun) => void;
	/** Why Forge cannot run right now; disables the run and regenerate buttons. */
	forgeBlockedReason?: string;
	detail?: ScannerForgeRun;
	check?: ScannerForgeCheck;
	loadingDetail: boolean;
	loadError?: string;
}) {
	const messages = getMessage();
	const state = forgePanelState({ forging, runs, selectedRun, detail, loadingDetail, loadError });
	const skillName = detail?.summary?.name || selectedRun?.summary?.name;
	const announce = (text: string) => messages.SCANNER_FORGE_STATUS_ANNOUNCE(text);
	let liveText = "";
	if (state === "running") liveText = announce(messages.SCANNER_FORGE_RUNNING_TITLE);
	else if (state === "failed") {
		liveText = announce(loadError ? messages.SCANNER_FORGE_LOAD_FAILED : messages.SCANNER_FORGE_FAILED_TITLE);
	} else if (state === "pruned") liveText = announce(messages.SCANNER_FORGE_CONTENT_PRUNED_TITLE);
	else if (state === "ready" && selectedRun) {
		liveText = messages.SCANNER_FORGE_SKILL_READY(
			skillName ? `${skillName} · ${selectedRun.fileName}` : selectedRun.fileName
		);
	}

	let body: ReactNode;
	if (state === "running" && forging) {
		body = <ForgeRunning forging={forging} onCancel={onCancel} />;
	} else if (state === "empty" || !selectedRun) {
		body = <ForgeEmpty prefillPolicies={prefillPolicies} onRunForge={onRunForge} blockedReason={forgeBlockedReason} />;
	} else if (state === "running") {
		// Started elsewhere, or still finishing after Cancel; the page refreshes until it settles.
		body = <ForgeRunning forging={forgingFromRun(selectedRun)} />;
	} else if (state === "failed") {
		body = (
			<ForgeError
				title={loadError ? messages.SCANNER_FORGE_LOAD_FAILED : messages.SCANNER_FORGE_FAILED_TITLE}
				message={loadError || selectedRun.error}
				runs={runs}
				selectedRun={selectedRun}
				onSelectRun={onSelectRun}
				onRunForge={onRunForge}
				blockedReason={forgeBlockedReason}
			/>
		);
	} else if (state === "loading") {
		body = (
			<div aria-busy="true" className="space-y-3 p-3">
				<Skeleton className="h-10 w-full" />
				<Skeleton className="h-14 w-full" />
				<Skeleton className="h-72 w-full" />
			</div>
		);
	} else if (state === "pruned") {
		body = (
			<ForgeContentPruned
				run={selectedRun}
				runs={runs}
				onSelectRun={onSelectRun}
				onRegenerate={onRegenerate}
				blockedReason={forgeBlockedReason}
			/>
		);
	} else {
		body = (
			<ScannerForgeSkillView
				run={selectedRun}
				detail={detail as ScannerForgeRun}
				check={check}
				runs={runs}
				onSelectRun={onSelectRun}
				onRegenerate={onRegenerate}
				forgeBlockedReason={forgeBlockedReason}
			/>
		);
	}

	// One live region stays mounted while the state changes, so a finished run is announced too.
	// The ticking elapsed clock lives in the body, outside it.
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<p role="status" className="sr-only">
				{liveText}
			</p>
			{body}
		</div>
	);
}
