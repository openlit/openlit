"use client";

import { useState, useEffect, useMemo } from "react";
import { Button } from "@/components/ui/button";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { toast } from "sonner";
import { Loader2, CheckCircle, Info, Settings, ExternalLink } from "lucide-react";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import getMessage from "@/constants/messages";
import SecretForm from "@/components/(playground)/vault/form";
import FeaturePageHeader from "@/components/(playground)/feature-page-header";
import {
	isChatProvider,
	OPENAI_COMPATIBLE_PROVIDER_ID,
} from "@/constants/chat-providers";
import { getProviderApiKeyUrl } from "@/lib/platform/providers/default-models";
import { isChatModel } from "@/lib/platform/providers/model-type";

interface ModelMetadata {
	id: string;
	displayName: string;
	contextWindow?: number;
	inputPricePerMToken?: number;
	outputPricePerMToken?: number;
	modelType?: string;
}

interface ProviderMetadata {
	providerId: string;
	displayName: string;
	baseUrl?: string;
	supportedModels: ModelMetadata[];
}

export default function ChatSettingsForm() {
	const m = getMessage();
	const [provider, setProvider] = useState("");
	const [model, setModel] = useState("");
	const [vaultId, setVaultId] = useState("");
	const [providers, setProviders] = useState<ProviderMetadata[]>([]);
	const [vaultSecrets, setVaultSecrets] = useState<any[]>([]);
	const [saving, setSaving] = useState(false);
	const [loading, setLoading] = useState(true);
	const [hasExistingConfig, setHasExistingConfig] = useState(false);

	// Load existing config, providers from manage-models, and vault secrets
	useEffect(() => {
		Promise.all([
			fetch("/api/chat/config").then((r) => r.json()),
			fetch("/api/openground/providers").then((r) => r.json()),
			fetch("/api/vault/get", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({}),
			}).then((r) => r.json()),
		])
			.then(([configRes, providersRes, vaultRes]) => {
				if (configRes.data?.provider) {
					setProvider(configRes.data.provider);
					setModel(configRes.data.model || "");
					setVaultId(configRes.data.vaultId || "");
					setHasExistingConfig(true);
				}
				if (Array.isArray(providersRes)) {
					setProviders(providersRes.filter((p: ProviderMetadata) => isChatProvider(p.providerId)));
				} else if (providersRes?.data && Array.isArray(providersRes.data)) {
					setProviders(providersRes.data.filter((p: ProviderMetadata) => isChatProvider(p.providerId)));
				}
				if (Array.isArray(vaultRes)) {
					setVaultSecrets(vaultRes);
				} else if (vaultRes?.data) {
					setVaultSecrets(vaultRes.data);
				}
			})
			.catch(() => {
				toast.error(m.CHAT_SETTINGS_LOAD_FAILED);
			})
			.finally(() => setLoading(false));
	}, []);

	const availableModels = useMemo(() => {
		if (!provider) return [];
		const p = providers.find((pr) => pr.providerId === provider);
		return (p?.supportedModels || []).filter(isChatModel);
	}, [provider, providers]);

	const handleProviderChange = (newProvider: string) => {
		setProvider(newProvider);
		const p = providers.find((pr) => pr.providerId === newProvider);
		const models = (p?.supportedModels || []).filter(isChatModel);
		const currentModelExists = models.some((md) => md.id === model);
		if (!currentModelExists) {
			setModel("");
		}
	};

	const keyRequired = provider !== OPENAI_COMPATIBLE_PROVIDER_ID;

	const handleSave = async () => {
		if (!provider || !model || (keyRequired && !vaultId)) {
			toast.error(m.CHAT_SETTINGS_FILL_ALL);
			return;
		}

		setSaving(true);
		try {
			const res = await fetch("/api/chat/config", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider, model, vaultId }),
			});

			if (!res.ok) {
				const err = await res.json();
				throw new Error(typeof err === "string" ? err : JSON.stringify(err));
			}

			setHasExistingConfig(true);
			toast.success(m.CHAT_SETTINGS_SAVED);
		} catch (e: any) {
			toast.error(e.message || m.CHAT_SETTINGS_SAVE_FAILED);
		} finally {
			setSaving(false);
		}
	};

	if (loading) {
		return (
			<div className="flex flex-col w-full h-full">
				<FeaturePageHeader
					eyebrow={m.CHAT_SETTINGS_TITLE}
					title={m.CHAT_SETTINGS_DESCRIPTION}
					icon={<Settings className="h-4 w-4" />}
					tone="border-primary/20 bg-primary/10 text-primary dark:border-primary/30 dark:bg-primary/15"
				/>
				<div className="flex flex-col w-full h-full items-center justify-center">
					<Loader2 className="h-6 w-6 animate-spin text-stone-400" />
				</div>
			</div>
		);
	}

	const selectedProviderObj = providers.find((p) => p.providerId === provider);
	const selectedProviderName = selectedProviderObj?.displayName;
	const selectedProviderApiKeyUrl = getProviderApiKeyUrl(provider);
	const selectedModelObj = availableModels.find((md) => md.id === model);
	const selectedModelName = selectedModelObj?.displayName;
	const selectedVaultName = vaultSecrets.find((s: any) => s.id === vaultId)?.key;

	return (
		<div className="flex h-full flex-col bg-white dark:bg-stone-950">
			<FeaturePageHeader
				eyebrow={m.CHAT_SETTINGS_TITLE}
				title={m.CHAT_SETTINGS_DESCRIPTION}
				icon={<Settings className="h-4 w-4" />}
				tone="border-primary/20 bg-primary/10 text-primary dark:border-primary/30 dark:bg-primary/15"
				actions={hasExistingConfig && (
					<div className="flex min-w-0 shrink-0 items-center gap-1.5 rounded-md border border-stone-200 bg-white px-2 py-1 dark:border-stone-800 dark:bg-stone-950">
						<CheckCircle className="h-3 w-3 shrink-0 text-green-600 dark:text-green-400" />
						<div className="flex gap-4 items-center min-w-0">
							<span className="text-[11px] font-medium leading-4 text-stone-900 dark:text-stone-100">
								{m.CONFIGURED}
							</span>
							<span className="max-w-[260px] truncate text-[10px] leading-3 text-stone-500 dark:text-stone-400">
								{selectedProviderName || provider} / {selectedModelName || model} / {selectedVaultName || vaultId}
							</span>
						</div>
						<Tooltip>
							<TooltipTrigger asChild>
								<Info className="h-3 w-3 shrink-0 cursor-help text-stone-400 hover:text-stone-600 dark:hover:text-stone-200" />
							</TooltipTrigger>
							<TooltipContent side="bottom" className="max-w-xs space-y-1.5 p-3 text-xs">
								<p className="font-medium">{m.CHAT_SETTINGS_CONFIG_TOOLTIP_TITLE}</p>
								<p><span className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_PROVIDER}:</span> {selectedProviderName || provider}</p>
								<p><span className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_MODEL}:</span> {selectedModelName || model}</p>
								<p><span className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_API_KEY}:</span> {selectedVaultName || m.CHAT_SETTINGS_CONFIG_API_KEY_CONFIGURED}</p>
								{selectedModelObj && (
									<>
										<hr className="border-stone-200 dark:border-stone-700" />
										<p className="font-medium">{m.CHAT_SETTINGS_CONFIG_PRICING}</p>
										<p><span className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_INPUT}:</span> ${selectedModelObj.inputPricePerMToken}/M {m.CHAT_TOKENS}</p>
										<p><span className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_OUTPUT}:</span> ${selectedModelObj.outputPricePerMToken}/M {m.CHAT_TOKENS}</p>
										<p><span className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_CONTEXT}:</span> {selectedModelObj.contextWindow?.toLocaleString()} {m.CHAT_TOKENS}</p>
										<hr className="border-stone-200 dark:border-stone-700" />
										<p className="font-medium">{m.CHAT_SETTINGS_CONFIG_COST_CALCULATION}</p>
										<p className="text-stone-400">{m.CHAT_SETTINGS_CONFIG_COST_FORMULA}</p>
									</>
								)}
							</TooltipContent>
						</Tooltip>
					</div>
				)}
			/>
			<div className="min-h-0 flex-1 overflow-auto px-4 py-4">
				<div className="max-w-lg space-y-6">
					<div className="space-y-2">
						<label className="text-sm font-medium text-stone-700 dark:text-stone-300">
							{m.CHAT_SETTINGS_PROVIDER_LABEL}
						</label>
						<Select value={provider} onValueChange={handleProviderChange}>
							<SelectTrigger className="bg-white dark:bg-stone-900">
								<SelectValue placeholder={m.CHAT_SETTINGS_PROVIDER_PLACEHOLDER} />
							</SelectTrigger>
							<SelectContent>
								{providers.map((p) => (
									<SelectItem key={p.providerId} value={p.providerId}>
										{p.displayName}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<div className="space-y-2">
						<label className="text-sm font-medium text-stone-700 dark:text-stone-300">
							{m.CHAT_SETTINGS_MODEL_LABEL}
						</label>
						<Select value={model} onValueChange={setModel} disabled={!provider}>
							<SelectTrigger className="bg-white dark:bg-stone-900">
								<SelectValue
									placeholder={
										provider
											? m.CHAT_SETTINGS_MODEL_PLACEHOLDER
											: m.CHAT_SETTINGS_SELECT_PROVIDER_FIRST
									}
								/>
							</SelectTrigger>
							<SelectContent>
								{availableModels.map((md) => (
									<SelectItem key={md.id} value={md.id}>
										{md.displayName}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<p className="text-xs text-stone-500 dark:text-stone-400">
							{m.CHAT_SETTINGS_MODEL_HINT}{" "}
							<a
								href="/costs?tab=models"
								className="underline hover:text-stone-600 dark:hover:text-stone-300"
							>
								{m.CHAT_SETTINGS_MANAGE_MODELS}
							</a>
							{m.CHAT_SETTINGS_MODEL_HINT_SUFFIX}
						</p>
					</div>

					<div className="space-y-2">
						<div className="flex items-center justify-between gap-2">
							<label className="text-sm font-medium text-stone-700 dark:text-stone-300">
								{m.CHAT_SETTINGS_API_KEY_LABEL}
							</label>
							{selectedProviderApiKeyUrl && (
								<a
									href={selectedProviderApiKeyUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
								>
									{m.PROVIDER_GET_API_KEY}
									<ExternalLink className="h-3 w-3" />
								</a>
							)}
						</div>
						<Select value={vaultId} onValueChange={setVaultId}>
							<SelectTrigger className="bg-white dark:bg-stone-900">
								<SelectValue placeholder={m.CHAT_SETTINGS_API_KEY_PLACEHOLDER} />
							</SelectTrigger>
							<SelectContent>
								{vaultSecrets.map((secret: any) => (
									<SelectItem key={secret.id} value={secret.id}>
										{secret.key}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						{!keyRequired && (
							<p className="text-xs text-stone-500 dark:text-stone-400">
								{m.PROVIDER_API_KEY_OPTIONAL_HINT}{" "}
								{m.OPENAI_COMPATIBLE_ENDPOINT_HINT(
									providers.find((p) => p.providerId === provider)?.baseUrl
								)}
							</p>
						)}
						<div className="flex flex-wrap items-center gap-1 text-xs text-stone-500 dark:text-stone-400">
							{m.CHAT_SETTINGS_API_KEY_HINT_PREFIX}{" "}
							<a
								href="/vault"
								className="underline hover:text-stone-600 dark:hover:text-stone-300"
							>
								{m.FEATURE_VAULT}
							</a>{" "}
							{m.CHAT_SETTINGS_API_KEY_HINT_SUFFIX}
							{" "}
							{m.CHAT_SETTINGS_OR}
							{" "}
							<SecretForm
								successCallback={() => {
									// Reload vault secrets after creation
									fetch("/api/vault/get", {
										method: "POST",
										headers: { "Content-Type": "application/json" },
										body: JSON.stringify({}),
									})
										.then((r) => r.json())
										.then((res) => {
											const secrets = Array.isArray(res) ? res : res?.data || [];
											setVaultSecrets(secrets);
											// Auto-select the newly created secret (last one)
											if (secrets.length > 0) {
												setVaultId(secrets[secrets.length - 1].id);
											}
										})
										.catch(() => { });
								}}
							>
								<Button
									variant="ghost"
									className="py-0 h-auto px-0 text-xs text-primary hover:bg-transparent underline"
								>
									{m.EVALUATION_CREATE_NEW}
								</Button>
							</SecretForm>
						</div>
					</div>

					<Button onClick={handleSave} disabled={saving}>
						{saving && <Loader2 className="h-4 w-4 mr-2 animate-spin" />}
						{hasExistingConfig ? m.OPENGROUND_UPDATE_CONFIGURATION : m.CHAT_SETTINGS_SAVE}
					</Button>
				</div>
			</div>
		</div>
	);
}
