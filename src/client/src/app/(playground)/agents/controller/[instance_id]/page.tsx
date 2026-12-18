"use client";

import { useState, useCallback, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import type {
	ControllerInstance,
	ControllerConfig,
	ControllerHealth,
	ControllerService,
	PayloadExtractionConfig,
} from "@/types/controller";
import useFetchWrapper from "@/utils/hooks/useFetchWrapper";
import { toast } from "sonner";
import { formatBrowserDateTime } from "@/utils/date";
import { useDynamicBreadcrumbs } from "@/utils/hooks/useBreadcrumbs";
import {
	ArrowLeft,
	ChevronDown,
	ChevronRight,
	Save,
	Loader2,
} from "lucide-react";
import LinuxSvg from "@/components/svg/linux";
import KubernetesSvg from "@/components/svg/kubernetes";
import DockerSvg from "@/components/svg/docker";
import { Button } from "@/components/ui/button";
import getMessage from "@/constants/messages";

const HEALTH_STYLES: Record<ControllerHealth, string> = {
	healthy: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
	active: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
	degraded:
		"bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
	error: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
	inactive:
		"bg-stone-100 text-stone-500 dark:bg-stone-800 dark:text-stone-400",
};

const SUPPORTED_PROVIDERS: Array<keyof PayloadExtractionConfig> = [
	"openai",
	"anthropic",
	"gemini",
	"qwen",
	"bedrock",
	"retrieval",
	"custom",
	"ollama",
];

// OpenAI-wire-compatible SaaS vendors discovery may report. They share the
// single OpenAI extractor (mirrors openAICompatible in the controller's obi.go).
const OPENAI_COMPATIBLE_PROVIDERS = new Set([
	"openai",
	"cohere",
	"mistral",
	"groq",
	"deepseek",
	"together",
	"fireworks",
	"orcarouter",
	"runcrate",
	"cheaperinference",
	"azure_inference",
	"azure_openai",
	"vercel_ai",
	"vertex_ai",
]);

// providerToExtractor maps a discovered provider string to the payload-extraction
// toggle that enables it, or null if it has no extractor.
function providerToExtractor(
	provider: string
): keyof PayloadExtractionConfig | null {
	if (OPENAI_COMPATIBLE_PROVIDERS.has(provider)) return "openai";
	if (provider === "anthropic") return "anthropic";
	if (provider === "gemini") return "gemini";
	if (provider === "qwen") return "qwen";
	if (provider === "bedrock") return "bedrock";
	if (provider === "retrieval") return "retrieval";
	if (provider === "custom") return "custom";
	if (provider === "ollama") return "ollama";
	return null;
}

// PROVIDER_LABELS humanizes every provider string discovery may emit (chips),
// which is a superset of the payload-extraction toggles. Discovered SaaS vendors
// keep their names for display even though they share the OpenAI extractor.
const PROVIDER_LABELS: Record<string, string> = {
	openai: getMessage().AGENTS_PROVIDER_OPENAI,
	anthropic: getMessage().AGENTS_PROVIDER_ANTHROPIC,
	gemini: getMessage().AGENTS_PROVIDER_GEMINI,
	qwen: getMessage().AGENTS_PROVIDER_QWEN,
	cohere: getMessage().AGENTS_PROVIDER_COHERE,
	mistral: getMessage().AGENTS_PROVIDER_MISTRAL,
	groq: getMessage().AGENTS_PROVIDER_GROQ,
	deepseek: getMessage().AGENTS_PROVIDER_DEEPSEEK,
	together: getMessage().AGENTS_PROVIDER_TOGETHER,
	fireworks: getMessage().AGENTS_PROVIDER_FIREWORKS,
	orcarouter: getMessage().AGENTS_PROVIDER_ORCAROUTER,
	runcrate: getMessage().AGENTS_PROVIDER_RUNCRATE,
	cheaperinference: getMessage().AGENTS_PROVIDER_CHEAPER_INFERENCE,
	vercel_ai: getMessage().AGENTS_PROVIDER_VERCEL_AI,
	vertex_ai: getMessage().AGENTS_PROVIDER_VERTEX_AI,
	azure_inference: getMessage().AGENTS_PROVIDER_AZURE_INFERENCE,
	bedrock: getMessage().AGENTS_PROVIDER_BEDROCK,
	retrieval: getMessage().AGENTS_PROVIDER_RETRIEVAL,
	ollama: getMessage().AGENTS_PROVIDER_OLLAMA,
	custom: getMessage().AGENTS_PROVIDER_CUSTOM,
};

const DEFAULT_PAYLOAD_EXTRACTION: PayloadExtractionConfig = {
	openai: false,
	anthropic: false,
	gemini: false,
	qwen: false,
	bedrock: false,
	retrieval: false,
	custom: false,
	ollama: false,
};

const DEFAULT_CONFIG: ControllerConfig = {
	export: {
		// Empty by default: the controller uses its own OTEL_EXPORTER_OTLP_ENDPOINT
		// (set per-deployment, e.g. the in-cluster collector). Only set this to
		// override that endpoint. A hardcoded localhost default would point the
		// controller at itself and silently drop telemetry.
		otlp_endpoint: "",
		otlp_headers: {},
		otlp_protocol: "http/protobuf",
	},
	discovery: {
		auto_discover: true,
		instrument: [],
		exclude: [],
	},
	payload_extraction: DEFAULT_PAYLOAD_EXTRACTION,
	custom_llm_hosts: [],
	environment: "default",
};

export default function ControllerDetailPage() {
	const params = useParams();
	const instanceId = params.instance_id as string;
	const router = useRouter();

	const {
		fireRequest: fetchInstance,
		data: instance,
		isLoading: instanceLoading,
		error: instanceError,
	} = useFetchWrapper<ControllerInstance>();

	useEffect(() => {
		if (instanceId) {
			fetchInstance({
				requestType: "GET",
				url: `/api/controller/instances/${instanceId}`,
				responseDataKey: "data",
				failureCb: (err: any) => {
					toast.error(`Failed to load controller: ${err}`);
				},
			});
		}
	}, [instanceId, fetchInstance]);
	useDynamicBreadcrumbs(
		{
			title: instance?.node_name || instance?.instance_id || getMessage().AGENTS_CONTROLLER_DEFAULT_TITLE,
		},
		[instance?.node_name, instance?.instance_id]
	);

	if (instanceLoading) {
		return (
			<div className="flex flex-col w-full gap-4 p-1">
				<div className="flex items-center justify-center py-16 text-stone-400">
					<Loader2 className="w-5 h-5 animate-spin mr-2" />
					{getMessage().AGENTS_LOADING_CONTROLLER}
				</div>
			</div>
		);
	}

	if (instanceError || !instance) {
		return (
			<div className="flex flex-col w-full gap-4 p-4">
				<button
					onClick={() => router.push("/agents?tab=controllers")}
					className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-stone-200 bg-stone-50 text-stone-600 transition hover:bg-stone-100 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800"
					title={getMessage().AGENTS_BACK_TO_HUB}
					aria-label={getMessage().AGENTS_BACK_TO_HUB}
				>
					<ArrowLeft className="h-3.5 w-3.5" />
				</button>
				<div className="text-center py-16 text-stone-500 dark:text-stone-400">
					Controller not found or failed to load.
				</div>
			</div>
		);
	}

	return (
		<div className="flex flex-col w-full gap-4 overflow-y-auto p-4">
			<button
				onClick={() => router.push("/agents?tab=controllers")}
				className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-stone-200 bg-stone-50 text-stone-600 transition hover:bg-stone-100 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-300 dark:hover:bg-stone-800"
				title={getMessage().AGENTS_BACK_TO_HUB}
				aria-label={getMessage().AGENTS_BACK_TO_HUB}
			>
				<ArrowLeft className="h-3.5 w-3.5" />
			</button>
			<ControllerHeader instance={instance} />
			<ControllerConfigEditor instance={instance} />
		</div>
	);
}

function ControllerHeader({ instance }: { instance: ControllerInstance }) {
	return (
		<div className="border dark:border-stone-800 rounded-lg p-6">
			<div className="flex items-start justify-between">
				<div className="flex items-start gap-4">
					<div className="w-10 h-10 bg-stone-200 dark:bg-stone-700 rounded-full flex items-center justify-center">
						{instance.mode === "kubernetes" ? (
							<KubernetesSvg className="w-5 h-5 text-stone-600 dark:text-stone-300" />
						) : instance.mode === "docker" ? (
							<DockerSvg className="w-5 h-5 text-stone-600 dark:text-stone-300" />
						) : (
							<LinuxSvg className="w-5 h-5 text-stone-600 dark:text-stone-300" />
						)}
					</div>
					<div>
						<h2 className="text-xl font-semibold text-stone-700 dark:text-stone-200">
							{instance.node_name || instance.instance_id}
						</h2>
						<p className="text-sm text-stone-500 dark:text-stone-400 mt-1">
							{instance.version && `v${instance.version} · `}
							{instance.mode === "kubernetes" ? getMessage().AGENTS_SYSTEM_KUBERNETES : instance.mode === "docker" ? getMessage().AGENTS_SYSTEM_DOCKER : getMessage().AGENTS_SYSTEM_LINUX} ·{" "}
							{getMessage().AGENTS_LAST_HEARTBEAT_PREFIX}
							{formatBrowserDateTime(instance.last_heartbeat)}
						</p>
					</div>
				</div>
			<Badge
				variant="outline"
				className={HEALTH_STYLES[instance.computed_status || instance.status] || ""}
			>
				{instance.computed_status || instance.status}
			</Badge>
			</div>
			<div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mt-5">
				<Stat label={getMessage().AGENTS_STAT_SERVICES_DISCOVERED} value={instance.services_discovered} />
				<Stat label={getMessage().AGENTS_STAT_INSTRUMENTED} value={instance.services_instrumented} />
			</div>
			{instance.resource_attributes &&
				Object.keys(instance.resource_attributes).length > 0 && (
					<ResourceAttributesPanel attrs={instance.resource_attributes} />
				)}
		</div>
	);
}

function Stat({ label, value }: { label: string; value: number }) {
	return (
		<div className="border dark:border-stone-800 rounded-lg p-3">
			<div className="text-lg font-semibold text-stone-900 dark:text-stone-100">
				{value}
			</div>
			<div className="text-xs text-stone-500 dark:text-stone-400">
				{label}
			</div>
		</div>
	);
}

function ResourceAttributesPanel({
	attrs,
}: {
	attrs: Record<string, string>;
}) {
	const entries = Object.entries(attrs).sort(([a], [b]) =>
		a.localeCompare(b)
	);
	return (
		<div className="mt-5 border dark:border-stone-800 rounded-lg overflow-hidden">
			<div className="px-4 py-2.5 bg-stone-50 dark:bg-stone-800 border-b border-stone-200 dark:border-stone-700">
				<span className="text-xs font-medium text-stone-500 dark:text-stone-400 uppercase tracking-wide">
					{getMessage().AGENTS_RESOURCE_ATTRIBUTES}
				</span>
			</div>
			<div className="max-h-72 overflow-y-auto px-4 py-3">
				<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2">
					{entries.map(([key, value]) => (
						<div key={key} className="flex flex-col min-w-0">
							<span className="text-[11px] text-stone-500 dark:text-stone-400 font-mono break-all">
								{key}
							</span>
							<span className="text-sm text-stone-700 dark:text-stone-300 break-all">
								{value}
							</span>
						</div>
					))}
				</div>
			</div>
		</div>
	);
}

function ControllerConfigEditor({
	instance,
}: {
	instance: ControllerInstance;
}) {
	const {
		fireRequest: fetchConfig,
		data: savedConfig,
		isLoading: configLoading,
		isFetched: configFetched,
	} = useFetchWrapper<ControllerConfig | null>();
	const {
		fireRequest: fetchServices,
		data: services,
		isFetched: servicesFetched,
	} = useFetchWrapper<ControllerService[]>();
	const { fireRequest: saveConfig, isLoading: saving } = useFetchWrapper();

	const [config, setConfig] = useState<ControllerConfig>(DEFAULT_CONFIG);

	useEffect(() => {
		fetchConfig({
			requestType: "GET",
			url: `/api/controller/config?instance_id=${instance.instance_id}`,
			responseDataKey: "data",
		});
	}, [instance.instance_id, fetchConfig]);

	useEffect(() => {
		fetchServices({
			requestType: "GET",
			url: "/api/controller/catalog",
			responseDataKey: "data",
		});
	}, [fetchServices]);

	useEffect(() => {
		if (!configFetched) return;
		const defaults = buildDefaultConfig(instance.instance_id, services || []);
		if (savedConfig) {
			setConfig(mergeConfig(defaults, savedConfig));
			return;
		}
		if (servicesFetched) {
			setConfig(defaults);
		}
	}, [configFetched, savedConfig, services, servicesFetched, instance.instance_id]);

	const handleSave = useCallback(() => {
		saveConfig({
			requestType: "POST",
			url: "/api/controller/config",
			body: JSON.stringify({
				instance_id: instance.instance_id,
				config,
			}),
			successCb: () => {
				toast.success(
					getMessage().AGENTS_CONFIG_SAVED
				);
			},
			failureCb: (err: any) => {
				toast.error(getMessage().AGENTS_CONFIG_SAVE_FAILED(err));
			},
		});
	}, [config, instance.instance_id, saveConfig]);

	if (configLoading && !configFetched) {
		return (
			<div className="flex items-center justify-center py-8 text-stone-400">
				<Loader2 className="w-4 h-4 animate-spin mr-2" />
				{getMessage().AGENTS_LOADING_CONFIG}
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-6">
			<div className="flex justify-end pt-2">
				<Button
					onClick={handleSave}
					disabled={saving}
					variant="default"
					className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium disabled:opacity-50 transition-colors"
				>
					{saving ? (
						<Loader2 className="w-4 h-4 animate-spin" />
					) : (
						<Save className="w-4 h-4" />
					)}
					{saving ? getMessage().AGENTS_SAVING : getMessage().AGENTS_SAVE_CONFIGURATION}
				</Button>
			</div>
			<div className="grid grid-cols-2 gap-6 w-full">
				<ConfigSection title={getMessage().AGENTS_CONFIG_GENERAL}>
					<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
						<div>
							<label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
								{getMessage().AGENTS_CONFIG_ENVIRONMENT}
							</label>
							<input
								type="text"
								value={config.environment || "default"}
								onChange={(e) =>
									setConfig((prev) => ({
										...prev,
										environment: e.target.value,
									}))
								}
								className="w-full px-3 py-2 text-sm border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
								placeholder={getMessage().AGENTS_CONFIG_ENVIRONMENT_PLACEHOLDER}
							/>
							<p className="text-xs text-stone-400 mt-1">
								{getMessage().AGENTS_CONFIG_ENVIRONMENT_HELP}
							</p>
						</div>
						<div>
							<label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
								{getMessage().AGENTS_CONFIG_POLL_INTERVAL}
							</label>
							<input
								type="number"
								min={5}
								max={300}
								value={config.poll_interval_seconds ?? 60}
								onChange={(e) =>
									setConfig((prev) => ({
										...prev,
										poll_interval_seconds: Math.max(
											5,
											Math.min(300, parseInt(e.target.value) || 60)
										),
									}))
								}
								className="w-full px-3 py-2 text-sm border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
							/>
							<p className="text-xs text-stone-400 mt-1">
								{getMessage().AGENTS_CONFIG_POLL_INTERVAL_HELP}
							</p>
						</div>
					</div>
				</ConfigSection>

			<ConfigSection title={getMessage().AGENTS_CONFIG_EXPORT_SETTINGS}>
				<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
					<div>
						<label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
							{getMessage().AGENTS_CONFIG_OTLP_ENDPOINT}
						</label>
						<input
							type="text"
							value={config.export.otlp_endpoint}
							onChange={(e) =>
								setConfig((prev) => ({
									...prev,
									export: {
										...prev.export,
										otlp_endpoint: e.target.value,
									},
								}))
							}
							className="w-full px-3 py-2 text-sm border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
							placeholder={getMessage().AGENTS_CONFIG_OTLP_ENDPOINT_PLACEHOLDER}
						/>
					</div>
					<div>
						<label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
							{getMessage().AGENTS_CONFIG_OTLP_PROTOCOL}
						</label>
						<select
							value={config.export.otlp_protocol}
							onChange={(e) =>
								setConfig((prev) => ({
									...prev,
									export: {
										...prev.export,
										otlp_protocol: e.target.value,
									},
								}))
							}
							className="w-full px-3 py-2 text-sm border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
						>
							<option value="http/protobuf">{getMessage().AGENTS_CONFIG_OTLP_PROTOCOL_HTTP}</option>
							<option value="grpc">{getMessage().AGENTS_CONFIG_OTLP_PROTOCOL_GRPC}</option>
						</select>
					</div>
				</div>
				<PerSignalEndpoints config={config} setConfig={setConfig} />
				<HeadersEditor
					headers={config.export.otlp_headers}
					onChange={(headers) =>
						setConfig((prev) => ({
							...prev,
							export: {
								...prev.export,
								otlp_headers: headers,
							},
						}))
					}
				/>
			</ConfigSection>

				<ConfigSection title={getMessage().AGENTS_CONFIG_DISCOVERY}>
					<div className="flex flex-col gap-3">
						<ToggleRow
							label={getMessage().AGENTS_CONFIG_AUTO_DISCOVER_LABEL}
							description={getMessage().AGENTS_CONFIG_AUTO_DISCOVER_DESCRIPTION}
							checked={config.discovery.auto_discover}
							onChange={(v) =>
								setConfig((prev) => ({
									...prev,
									discovery: {
										...prev.discovery,
										auto_discover: v,
									},
								}))
							}
						/>
					</div>
				</ConfigSection>

				<ConfigSection title={getMessage().AGENTS_CONFIG_CUSTOM_LLM_HOSTS}>
					<p className="text-xs text-stone-400 mb-3">
						{getMessage().AGENTS_CONFIG_CUSTOM_LLM_HOSTS_HELP}
					</p>
					<input
						type="text"
						value={(config.custom_llm_hosts || []).join(", ")}
						onChange={(e) =>
							setConfig((prev) => ({
								...prev,
								custom_llm_hosts: e.target.value
									.split(",")
									.map((h) => h.trim())
									.filter(Boolean),
							}))
						}
						className="w-full px-3 py-2 text-sm border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
						placeholder={getMessage().AGENTS_CONFIG_CUSTOM_LLM_HOSTS_PLACEHOLDER}
					/>
				</ConfigSection>

				<ConfigSection title={getMessage().AGENTS_CONFIG_PAYLOAD_EXTRACTION}>
					<p className="text-xs text-stone-400 mb-3">
						{getMessage().AGENTS_CONFIG_PAYLOAD_EXTRACTION_HELP}
					</p>
					<div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
						{SUPPORTED_PROVIDERS.map((key) => (
							<ToggleRow
								key={key}
								label={PROVIDER_LABELS[key]}
								checked={config.payload_extraction[key]}
								onChange={(v) =>
									setConfig((prev) => ({
										...prev,
										payload_extraction: {
											...prev.payload_extraction,
											[key]: v,
										},
									}))
								}
								compact
							/>
						))}
					</div>
				</ConfigSection>
			</div>
		</div>
	);
}

function PerSignalEndpoints({
	config,
	setConfig,
}: {
	config: ControllerConfig;
	setConfig: React.Dispatch<React.SetStateAction<ControllerConfig>>;
}) {
	const [expanded, setExpanded] = useState(
		!!(
			config.export.otlp_traces_endpoint ||
			config.export.otlp_metrics_endpoint ||
			config.export.otlp_logs_endpoint
		)
	);

	const fields: {
		key: "otlp_traces_endpoint" | "otlp_metrics_endpoint" | "otlp_logs_endpoint";
		label: string;
		placeholder: string;
	}[] = [
		{
			key: "otlp_traces_endpoint",
			label: "Traces Endpoint",
			placeholder: "e.g. http://victoria-traces:4318",
		},
		{
			key: "otlp_metrics_endpoint",
			label: "Metrics Endpoint",
			placeholder: "e.g. http://victoria-metrics:4318",
		},
		{
			key: "otlp_logs_endpoint",
			label: "Logs Endpoint",
			placeholder: "e.g. http://victoria-logs:4318",
		},
	];

	return (
		<div className="mt-3">
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				className="flex items-center gap-1 text-xs text-stone-500 hover:text-stone-700 dark:text-stone-400 dark:hover:text-stone-300 transition-colors"
			>
				{expanded ? (
					<ChevronDown className="w-3 h-3" />
				) : (
					<ChevronRight className="w-3 h-3" />
				)}
				Per-signal endpoint overrides
			</button>
			{expanded && (
				<div className="mt-2 grid grid-cols-1 sm:grid-cols-3 gap-3">
					{fields.map(({ key, label, placeholder }) => (
						<div key={key}>
							<label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-1">
								{label}
							</label>
							<input
								type="text"
								value={config.export[key] || ""}
								onChange={(e) =>
									setConfig((prev) => ({
										...prev,
										export: {
											...prev.export,
											[key]: e.target.value,
										},
									}))
								}
								className="w-full px-3 py-2 text-sm border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
								placeholder={placeholder}
							/>
						</div>
					))}
					<p className="col-span-full text-xs text-stone-400">
						Leave empty to use the main OTLP endpoint for all signals.
					</p>
				</div>
			)}
		</div>
	);
}

function ConfigSection({
	title,
	children,
}: {
	title: string;
	children: React.ReactNode;
}) {
	const [open, setOpen] = useState(true);

	return (
		<div className="border dark:border-stone-800 rounded-lg overflow-hidden">
			<button
				onClick={() => setOpen(!open)}
				className="w-full flex items-center justify-between px-4 py-3 bg-white dark:bg-stone-800 hover:bg-stone-50 dark:hover:bg-stone-800/80 transition-colors"
			>
				<span className="text-sm font-medium text-stone-700 dark:text-stone-300">
					{title}
				</span>
				{open ? (
					<ChevronDown className="w-4 h-4 text-stone-400" />
				) : (
					<ChevronRight className="w-4 h-4 text-stone-400" />
				)}
			</button>
			{open && (
				<div className="px-4 py-4 bg-white dark:bg-stone-800/50 border-t border-stone-200 dark:border-stone-700 h-full">
					{children}
				</div>
			)}
		</div>
	);
}

function ToggleRow({
	label,
	description,
	checked,
	onChange,
	compact,
}: {
	label: string;
	description?: string;
	checked: boolean;
	onChange: (v: boolean) => void;
	compact?: boolean;
}) {
	return (
		<label
			className={`flex items-center justify-between ${compact ? "py-1" : "py-2"} cursor-pointer group`}
		>
			<div className="flex-1 mr-3">
				<span
					className={`text-stone-700 dark:text-stone-300 ${compact ? "text-xs" : "text-sm font-medium"}`}
				>
					{label}
				</span>
				{description && (
					<p className="text-xs text-stone-400 mt-0.5">
						{description}
					</p>
				)}
			</div>
			<div
				role="switch"
				aria-checked={checked}
				onClick={() => onChange(!checked)}
				className={`relative inline-flex h-5 w-9 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
					checked
						? "bg-stone-900 dark:bg-stone-100"
						: "bg-stone-300 dark:bg-stone-600"
				}`}
			>
				<span
					className={`pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white dark:bg-stone-900 shadow ring-0 transition duration-200 ease-in-out ${
						checked ? "translate-x-4" : "translate-x-0"
					}`}
				/>
			</div>
		</label>
	);
}

function HeadersEditor({
	headers,
	onChange,
}: {
	headers: Record<string, string>;
	onChange: (headers: Record<string, string>) => void;
}) {
	const entries = Object.entries(headers);

	const addHeader = () => {
		onChange({ ...headers, "": "" });
	};

	const removeHeader = (key: string) => {
		const next = { ...headers };
		delete next[key];
		onChange(next);
	};

	const updateHeader = (oldKey: string, newKey: string, value: string) => {
		const next: Record<string, string> = {};
		for (const [k, v] of Object.entries(headers)) {
			if (k === oldKey) {
				next[newKey] = value;
			} else {
				next[k] = v;
			}
		}
		onChange(next);
	};

	return (
		<div className="mt-3">
			<label className="block text-xs font-medium text-stone-500 dark:text-stone-400 mb-2">
				{getMessage().AGENTS_CONFIG_OTLP_HEADERS}
			</label>
			{entries.length > 0 && (
				<div className="flex flex-col gap-2 mb-2">
					{entries.map(([key, value], idx) => (
						<div key={idx} className="flex items-center gap-2">
							<input
								type="text"
								value={key}
								onChange={(e) =>
									updateHeader(key, e.target.value, value)
								}
								placeholder={getMessage().AGENTS_CONFIG_HEADER_NAME_PLACEHOLDER}
								className="flex-1 px-2 py-1.5 text-xs border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
							/>
							<input
								type="text"
								value={value}
								onChange={(e) =>
									updateHeader(key, key, e.target.value)
								}
								placeholder={getMessage().AGENTS_CONFIG_HEADER_VALUE_PLACEHOLDER}
								className="flex-1 px-2 py-1.5 text-xs border dark:border-stone-700 rounded-md bg-white dark:bg-stone-800 text-stone-900 dark:text-stone-100 focus:outline-none focus:ring-1 focus:ring-stone-400"
							/>
							<button
								onClick={() => removeHeader(key)}
								className="text-xs text-red-500 hover:text-red-700 dark:hover:text-red-400 px-1"
							>
								{getMessage().AGENTS_CONFIG_HEADER_REMOVE}
							</button>
						</div>
					))}
				</div>
			)}
			<button
				onClick={addHeader}
				className="text-xs text-stone-500 hover:text-stone-700 dark:hover:text-stone-300 underline"
			>
				{getMessage().AGENTS_CONFIG_ADD_HEADER}
			</button>
		</div>
	);
}

function mergeConfig(
	defaults: ControllerConfig,
	saved: ControllerConfig
): ControllerConfig {
	return {
		export: {
			otlp_endpoint:
				saved.export?.otlp_endpoint || defaults.export.otlp_endpoint,
			otlp_headers:
				saved.export?.otlp_headers || defaults.export.otlp_headers,
			otlp_protocol:
				saved.export?.otlp_protocol || defaults.export.otlp_protocol,
			otlp_traces_endpoint: saved.export?.otlp_traces_endpoint || "",
			otlp_metrics_endpoint: saved.export?.otlp_metrics_endpoint || "",
			otlp_logs_endpoint: saved.export?.otlp_logs_endpoint || "",
		},
		discovery: {
			auto_discover:
				saved.discovery?.auto_discover ??
				defaults.discovery.auto_discover,
			instrument:
				saved.discovery?.instrument || defaults.discovery.instrument,
			exclude: saved.discovery?.exclude || defaults.discovery.exclude,
			kubernetes: saved.discovery?.kubernetes,
		},
		payload_extraction: {
			...defaults.payload_extraction,
			...saved.payload_extraction,
		},
		custom_llm_hosts:
			saved.custom_llm_hosts || defaults.custom_llm_hosts || [],
		environment: saved.environment || defaults.environment || "default",
	};
}

function buildDefaultConfig(
	instanceId: string,
	services: ControllerService[]
): ControllerConfig {
	const relevantServices = services.filter(
		(service) => service.controller_instance_id === instanceId
	);
	const sourceServices = relevantServices.some(
		(service) => service.instrumentation_status === "instrumented"
	)
		? relevantServices.filter(
				(service) => service.instrumentation_status === "instrumented"
			)
		: relevantServices;

	const payloadExtraction = { ...DEFAULT_PAYLOAD_EXTRACTION };
	for (const service of sourceServices) {
		for (const provider of service.llm_providers || []) {
			const key = providerToExtractor(provider);
			if (key) {
				payloadExtraction[key] = true;
			}
		}
	}

	return {
		...DEFAULT_CONFIG,
		payload_extraction: payloadExtraction,
	};
}
