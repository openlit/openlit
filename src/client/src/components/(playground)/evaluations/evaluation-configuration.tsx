"use client";

import SecretForm from "@/components/(playground)/vault/form";
import { Button } from "@/components/ui/button";
import { EVALUATION_ENGINES } from "@/constants/evaluation-engines";
import { CLIENT_EVENTS } from "@/constants/events";
import getMessage from "@/constants/messages";
import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@/constants/chat-providers";
import { EvaluationConfig } from "@/types/evaluation";
import useFetchWrapper from "@/utils/hooks/useFetchWrapper";
import { usePostHog } from "posthog-js/react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import Link from "next/link";
import { Zap, Settings2, Clock, Play, Info, SettingsIcon, ExternalLink } from "lucide-react";
import { ProviderMetadata } from "@/types/openground";
import { Badge } from "@/components/ui/badge";
import { evalSampleRateToPercent } from "@/constants/evaluation-sampling";
import { getProviderApiKeyUrl } from "@/lib/platform/providers/default-models";
import { isChatModel } from "@/lib/platform/providers/model-type";
const EvaluationVaultCreate = ({
	successCallback,
}: {
	successCallback: () => void;
}) => (
	<div className="flex flex-wrap items-center gap-1 w-full text-stone-600 dark:text-stone-400 text-sm mt-1">
		{getMessage().EVALUATION_VAULT_KEY_NOT_FOUND}
		<SecretForm successCallback={successCallback}>
			<Button
				variant="ghost"
				className="py-0 h-auto px-0 text-xs text-primary hover:bg-transparent"
			>
				{getMessage().EVALUATION_CREATE_NEW}
			</Button>
		</SecretForm>
	</div>
);

const EVALUATION_TOAST_ID = "evaluation-config";

export default function EvaluationConfiguration() {
	const m = getMessage();
	const [provider, setProvider] = useState("");
	const [model, setModel] = useState("");
	const [autoEvaluation, setAutoEvaluation] = useState(false);
	const [recurringTime, setRecurringTime] = useState("");
	const [sampleRatePercent, setSampleRatePercent] = useState(
		evalSampleRateToPercent(undefined)
	);
	const [vaultId, setVaultId] = useState("");
	const [vaultKeys, setVaultKeys] = useState<{ label: string; value: string }[]>(
		[]
	);

	const {
		fireRequest: getConfig,
		data: config,
		isLoading: isLoadingConfig,
	} = useFetchWrapper<EvaluationConfig>();
	const { fireRequest: saveConfig, isLoading: isSaving } = useFetchWrapper();
	const { fireRequest: getVaultKeys } = useFetchWrapper();
	const { data: providers, fireRequest: fetchProviders } =
		useFetchWrapper<ProviderMetadata[]>();
	const posthog = usePostHog();

	useEffect(() => {
		getConfig({
			requestType: "GET",
			url: "/api/evaluation/config",
			responseDataKey: "data",
		});
		getVaultKeys({
			requestType: "POST",
			url: "/api/vault/get",
			responseDataKey: "data",
			body: JSON.stringify({}),
			successCb: (res: any) => {
				setVaultKeys(
					res?.length ? res.map((k: any) => ({ label: k.key, value: k.id })) : []
				);
			},
		});
		fetchProviders({
			requestType: "GET",
			url: "/api/openground/providers",
		});
	}, []);

	useEffect(() => {
		if (config) {
			setProvider(config.provider || "");
			setModel(config.model || "");
			setAutoEvaluation(config.auto || false);
			setRecurringTime(config.recurringTime || "");
			setVaultId(config.vaultId || "");
			const meta = JSON.parse(config.meta || "{}");
			setSampleRatePercent(evalSampleRateToPercent(meta.evalSampleRate));
		}
	}, [config]);

	const selectedProviderMeta = useMemo(
		() => (providers || []).find((p) => p.providerId === provider),
		[providers, provider]
	);
	const selectedProviderApiKeyUrl = useMemo(
		() => getProviderApiKeyUrl(provider, selectedProviderMeta?.apiKeyUrl),
		[provider, selectedProviderMeta]
	);
	const modelOptions = useMemo(
		() => (selectedProviderMeta?.supportedModels || []).filter(isChatModel),
		[selectedProviderMeta]
	);
	const engine =
		provider === "typesafe"
			? "typesafe"
			: EVALUATION_ENGINES.find((e) => e.id === "vercel")?.id || "vercel";

	const handleSave = () => {
		const keyRequired = provider !== OPENAI_COMPATIBLE_PROVIDER_ID;
		if (!provider || !model || (keyRequired && !vaultId)) {
			toast.error(m.EVALUATION_CONFIG_INVALID, {
				id: EVALUATION_TOAST_ID,
			});
			return;
		}

		const parsedSampleRate = Number.parseFloat(sampleRatePercent);
		if (autoEvaluation) {
			if (
				!Number.isFinite(parsedSampleRate) ||
				parsedSampleRate < 0 ||
				parsedSampleRate > 100
			) {
				toast.error(m.EVALUATION_SAMPLE_RATE_PERCENT_INVALID, {
					id: EVALUATION_TOAST_ID,
				});
				return;
			}
		}

		toast.loading(m.EVALUATION_CONFIG_MODIFYING, {
			id: EVALUATION_TOAST_ID,
		});

		const meta = JSON.parse(config?.meta || "{}");
		meta.engine = engine;
		if (autoEvaluation) {
			meta.evalSampleRate = parsedSampleRate / 100;
		}

		saveConfig({
			body: JSON.stringify({
				id: config?.id,
				provider,
				model,
				vaultId,
				auto: autoEvaluation,
				recurringTime: recurringTime || "* * * * *",
				meta: JSON.stringify(meta),
			}),
			requestType: "POST",
			url: "/api/evaluation/config",
			responseDataKey: "data",
			successCb: () => {
				toast.success(
					config?.id ? m.EVALUATION_UPDATED : m.EVALUATION_CREATED,
					{ id: EVALUATION_TOAST_ID }
				);
				getConfig({
					requestType: "GET",
					url: "/api/evaluation/config",
					responseDataKey: "data",
				});
				posthog?.capture(
					config?.id
						? CLIENT_EVENTS.EVALUATION_CONFIG_UPDATED_SUCCESS
						: CLIENT_EVENTS.EVALUATION_CONFIG_CREATED_SUCCESS
				);
			},
			failureCb: (err?: string) => {
				toast.error(err || m.EVALUATION_CONFIG_UPDATING_FAILED, {
					id: EVALUATION_TOAST_ID,
				});
			},
		});
	};

	if (isLoadingConfig && !config) {
		return (
			<div className="animate-pulse grid gap-4 w-full max-w-3xl">
				<div className="h-40 bg-stone-100 dark:bg-stone-900" />
			</div>
		);
	}

	return (
		<div className="flex flex-col w-full gap-4">
			<Card className="border border-stone-200 bg-stone-50 dark:border-stone-800 dark:bg-stone-900/50">
				<CardContent className="p-4">
					<div className="flex gap-3">
						<Info className="size-4 text-stone-500 dark:text-stone-400 shrink-0 mt-0.5" />
						<div className="text-sm text-stone-600 dark:text-stone-400">
							<p className="font-medium text-stone-700 dark:text-stone-300 mb-1">
								{m.EVALUATION_MANUAL_AND_AUTO}
							</p>
							<p>{m.EVALUATION_MANUAL_AND_AUTO_DESCRIPTION}</p>
						</div>
					</div>
				</CardContent>
			</Card>

			<div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
				<div className="lg:col-span-2 grid gap-4">
					<Card className="border border-stone-200 dark:border-stone-800">
						<CardHeader className="p-4 pb-2">
							<CardTitle className="flex items-center gap-2 text-sm font-medium text-stone-700 dark:text-stone-300">
								<Settings2 className="size-4" />
								{m.EVALUATION_CONFIG_SECTION}
							</CardTitle>
							<p className="text-xs font-normal text-stone-500 dark:text-stone-400">
								{m.EVALUATION_ENGINE_DESCRIPTION}
							</p>
						</CardHeader>
						<CardContent className="flex flex-col gap-4 p-4 pt-0">
							<div className="grid gap-3">
								<div className="flex items-center justify-between">
									<Label>{m.EVALUATION_PROVIDER_LABEL}</Label>
									<Link href="/costs?tab=models">
										<Button
											variant="ghost"
											size="sm"
											className="h-7 text-xs px-2"
										>
											<SettingsIcon className="h-3 w-3 mr-1" />
											{m.OPENGROUND_MANAGE_MODELS}
										</Button>
									</Link>
								</div>
								<Select
									value={provider}
									onValueChange={(v) => {
										setProvider(v);
										setModel("");
									}}
								>
									<SelectTrigger>
										<SelectValue placeholder={m.EVALUATION_SELECT_PROVIDER} />
									</SelectTrigger>
									<SelectContent>
										{(providers || []).map((p) => (
											<SelectItem key={p.providerId} value={p.providerId}>
												{p.displayName}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<div className="grid gap-3">
								<Label>{m.EVALUATION_MODEL_LABEL}</Label>
								<Select
									value={model}
									onValueChange={setModel}
									disabled={!provider}
								>
									<SelectTrigger className="h-auto">
										<SelectValue
											placeholder={
												provider
													? m.EVALUATION_MODEL_PLACEHOLDER
													: m.EVALUATION_SELECT_PROVIDER_FIRST
											}
										/>
									</SelectTrigger>
									<SelectContent>
										{modelOptions.map((modelOption) => (
											<SelectItem key={modelOption.id} value={modelOption.id}>
												<div className="flex flex-col items-start gap-0.5">
													<span className="text-sm">
														{modelOption.displayName}
													</span>
													<div className="flex gap-1.5 text-xs text-stone-500">
														<Badge
															variant="secondary"
															className="text-xs h-4 px-1"
														>
															{modelOption.contextWindow.toLocaleString()}
														</Badge>
														<Badge
															variant="outline"
															className="text-xs h-4 px-1"
														>
															{m.EVALUATION_MODEL_PRICE_PER_M_TOKENS(
																modelOption.inputPricePerMToken
															)}
														</Badge>
													</div>
												</div>
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								<p className="text-xs text-stone-500 dark:text-stone-400">
									{m.EVALUATION_MODEL_CUSTOM_HINT}
								</p>
								{provider === "typesafe" && (
									<p className="text-xs text-stone-500 dark:text-stone-400">
										{m.EVALUATION_TYPESAFE_HINT}
									</p>
								)}
							</div>

							<div className="grid gap-3">
								<div className="flex items-center justify-between gap-2">
									<Label>{m.EVALUATION_API_KEY_VAULT}</Label>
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
									<SelectTrigger>
										<SelectValue placeholder={m.EVALUATION_SELECT_VAULT_KEY} />
									</SelectTrigger>
									<SelectContent>
										{vaultKeys.map((o) => (
											<SelectItem key={o.value} value={o.value}>
												{o.label}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
								{provider === OPENAI_COMPATIBLE_PROVIDER_ID && (
									<p className="text-xs text-stone-500 dark:text-stone-400">
										{m.PROVIDER_API_KEY_OPTIONAL_HINT}{" "}
										{m.OPENAI_COMPATIBLE_ENDPOINT_HINT(selectedProviderMeta?.baseUrl)}
									</p>
								)}
								<EvaluationVaultCreate
									successCallback={() =>
										getVaultKeys({
											requestType: "POST",
											url: "/api/vault/get",
											responseDataKey: "data",
											body: JSON.stringify({}),
											successCb: (res: any) => {
												setVaultKeys(
													res?.length
														? res.map((k: any) => ({
																label: k.key,
																value: k.id,
															}))
														: []
												);
											},
										})
									}
								/>
							</div>
						</CardContent>
					</Card>
				</div>

				<div className="grid gap-4 content-start">
					<Card className="border border-stone-200 dark:border-stone-800">
						<CardHeader className="p-4 pb-2">
							<CardTitle className="flex items-center gap-2 text-sm font-medium text-stone-700 dark:text-stone-300">
								<Zap className="size-4" />
								{m.EVALUATION_AUTO_TITLE}
							</CardTitle>
							<p className="text-xs font-normal text-stone-500 dark:text-stone-400">
								{m.EVALUATION_AUTO_DESCRIPTION}
							</p>
						</CardHeader>
						<CardContent className="flex flex-col gap-4 p-4 pt-0">
							<div className="flex items-center justify-between gap-3 rounded-md border border-stone-200 dark:border-stone-800 p-3">
								<div className="space-y-0.5">
									<Label>{m.EVALUATION_ENABLE_AUTO}</Label>
									<p className="text-xs text-stone-500 dark:text-stone-400">
										{m.EVALUATION_ENABLE_AUTO_DESCRIPTION}
									</p>
								</div>
								<Switch
									checked={autoEvaluation}
									onCheckedChange={setAutoEvaluation}
								/>
							</div>
							{autoEvaluation && (
								<div className="grid gap-3">
									<Label className="flex items-center gap-2">
										<Clock className="size-3.5" />
										{m.EVALUATION_CRON_SCHEDULE}
									</Label>
									<Input
										placeholder={m.EVALUATION_CRON_PLACEHOLDER}
										value={recurringTime}
										onChange={(e) => setRecurringTime(e.target.value)}
									/>
									<p className="text-xs text-stone-500 dark:text-stone-400">
										{m.EVALUATION_CRON_HELP}
									</p>
									<Label>{m.EVALUATION_SAMPLE_RATE_LABEL}</Label>
									<Input
										type="number"
										min={0}
										max={100}
										step={1}
										value={sampleRatePercent}
										onChange={(e) => setSampleRatePercent(e.target.value)}
									/>
									<p className="text-xs text-stone-500 dark:text-stone-400">
										{m.EVALUATION_SAMPLE_RATE_DESCRIPTION}
									</p>
								</div>
							)}
						</CardContent>
					</Card>

					<Button
						onClick={handleSave}
						disabled={isSaving}
						size="sm"
						className={`h-8 w-full ${isSaving ? "animate-pulse" : ""}`}
					>
						{isSaving
							? m.EVALUATION_SAVING
							: config?.id
								? m.EVALUATION_SAVE_CHANGES
								: m.EVALUATION_CREATE_CONFIG}
					</Button>

					<Card className="border border-stone-200 dark:border-stone-800">
						<CardHeader className="p-4 pb-2">
							<CardTitle className="flex items-center gap-2 text-sm font-medium text-stone-700 dark:text-stone-300">
								<Play className="size-4" />
								{m.EVALUATION_MANUAL_TITLE}
							</CardTitle>
							<p className="text-xs font-normal text-stone-500 dark:text-stone-400">
								{m.EVALUATION_MANUAL_DESCRIPTION}
							</p>
						</CardHeader>
						<CardContent className="flex flex-col gap-4 p-4 pt-0">
							<ol className="list-decimal list-inside space-y-2 text-sm text-stone-600 dark:text-stone-400">
								<li>{m.EVALUATION_MANUAL_STEP_1}</li>
								<li>{m.EVALUATION_MANUAL_STEP_2}</li>
								<li>{m.EVALUATION_MANUAL_STEP_3}</li>
							</ol>
							<Link href="/telemetry">
								<Button variant="outline" size="sm" className="h-8">
									{m.EVALUATION_GO_TO_TRACES}
								</Button>
							</Link>
						</CardContent>
					</Card>
				</div>
			</div>

		</div>
	);
}
