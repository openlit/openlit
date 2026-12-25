"use client";

import { FileCode2, Hammer } from "lucide-react";
import ScannerForgePanel from "@/components/(playground)/scanner/scanner-forge-panel";
import ScannerForgeParamsDialog from "@/components/(playground)/scanner/scanner-forge-params-dialog";
import { ScannerForgeStatusBadge } from "@/components/(playground)/scanner/scanner-forge-skill-view";
import type { ScannerForgeState } from "@/components/(playground)/scanner/use-scanner-forge";
import {
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { TabsContent, TabsTrigger } from "@/components/ui/tabs";
import getMessage from "@/constants/messages";

type SectionProps = { forge: ScannerForgeState };

/** Skill entries of the Run scan menu; renders nothing for connectors without forge. */
export function ScannerForgeMenuItems({ forge }: SectionProps) {
	const messages = getMessage();
	const { forging, forgeBlockedReason, forgePrefill } = forge;
	if (!forge.enabled) return null;
	return (
		<>
			<DropdownMenuSeparator />
			<DropdownMenuLabel className="flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-wide text-stone-500 dark:text-stone-400">
				<Hammer className="size-3" />
				{messages.SCANNER_MENU_FORGE}
			</DropdownMenuLabel>
			<DropdownMenuItem
				className="flex-col items-start gap-0.5"
				disabled={Boolean(forging) || Boolean(forgeBlockedReason)}
				title={forgeBlockedReason}
				onSelect={() => void forge.runForge()}
			>
				<span>{messages.SCANNER_FORGE_RUN}</span>
				<span className="text-[10px] text-muted-foreground">
					{forgeBlockedReason ||
						(forgePrefill
							? messages.SCANNER_FORGE_RUN_HINT(forgePrefill.policies.join(", "))
							: messages.SCANNER_FORGE_RUN_HINT_EMPTY)}
				</span>
			</DropdownMenuItem>
			<DropdownMenuItem
				className={forgeBlockedReason ? "flex-col items-start gap-0.5" : undefined}
				disabled={Boolean(forging) || Boolean(forgeBlockedReason)}
				title={forgeBlockedReason}
				onSelect={() => forge.setForgeParamsOpen(true)}
			>
				<span>{messages.SCANNER_FORGE_RUN_PARAMS}</span>
				{forgeBlockedReason ? (
					<span className="text-[10px] text-muted-foreground">{forgeBlockedReason}</span>
				) : null}
			</DropdownMenuItem>
		</>
	);
}

export function ScannerForgeTabTrigger({
	forge,
	className,
}: SectionProps & { className?: string }) {
	const messages = getMessage();
	return (
		<TabsTrigger value="forge" className={className}>
			<FileCode2 className="size-3.5" />
			{messages.SCANNER_TAB_FORGE}
			{forge.forgeBadge ? <ScannerForgeStatusBadge {...forge.forgeBadge} /> : null}
		</TabsTrigger>
	);
}

export function ScannerForgeTabContent({
	forge,
	repoKey,
}: SectionProps & { repoKey?: string }) {
	const { forgeRun } = forge;
	return (
		<TabsContent value="forge" className="m-0 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
			<ScannerForgePanel
				key={`forge-${repoKey || "empty"}`}
				runs={forge.repoForgeRuns}
				selectedRun={forge.selectedForgeRun}
				onSelectRun={forge.setForgeRunId}
				forging={forge.forging}
				onCancel={forge.cancelForge}
				prefillPolicies={forge.forgePrefill?.policies || []}
				onRunForge={() => void forge.runForge()}
				onRegenerate={forge.regenerateForge}
				forgeBlockedReason={forge.forgeBlockedReason}
				detail={forgeRun.detail}
				check={forgeRun.check}
				loadingDetail={forgeRun.loading}
				loadError={forgeRun.error}
			/>
		</TabsContent>
	);
}

export function ScannerForgeDialog({ forge }: SectionProps) {
	if (!forge.forgeParamsOpen) return null;
	return (
		<ScannerForgeParamsDialog
			open={forge.forgeParamsOpen}
			defaults={forge.forgeDefaults}
			prefill={forge.forgePrefill}
			schema={forge.forgeSchema}
			onClose={() => forge.setForgeParamsOpen(false)}
			onRun={(input) => void forge.runForge(input)}
		/>
	);
}
