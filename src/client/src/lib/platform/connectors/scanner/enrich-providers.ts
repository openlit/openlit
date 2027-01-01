/**
 * Enrich providers a scanner adapter offers, and their keys in Vault.
 *
 * Keys are looked up by the env var name in the adapter's provider spec (for
 * example `ANTHROPIC_API_KEY`) among the current user's Vault secrets. Listing
 * never reads secret values; only a run resolves the value, inside the request.
 */

import { getSecrets } from "@/lib/platform/vault";
import { DEFAULT_MODELS_BY_PROVIDER } from "@/lib/platform/providers/default-models";
import {
	SCANNER_ENRICH_KEY_MISSING,
	SCANNER_ENRICH_PROVIDER_NOT_OFFERED,
	SCANNER_ENRICH_VAULT_UNAVAILABLE,
} from "@/constants/messages/en";
import type { ScannerEnrichProvider, ScannerEnrichProviderSpec } from "./types";

export type ScannerEnrichProviderInfo = ScannerEnrichProviderSpec & {
	hasKey: boolean;
	models: string[];
};

const NON_CHAT_MODEL = /embed|tts|whisper|dall-e|moderation/i;

/** Chat models from OpenLIT's built-in catalog, newest first. */
export function scannerEnrichModels(provider: ScannerEnrichProvider): string[] {
	return (DEFAULT_MODELS_BY_PROVIDER[provider] || [])
		.filter((model) => (!model.modelType || model.modelType === "chat") && !NON_CHAT_MODEL.test(model.id))
		.map((model) => model.id)
		.reverse();
}

async function vaultHasKey(key: string): Promise<boolean> {
	let result: Awaited<ReturnType<typeof getSecrets>>;
	try {
		result = await getSecrets({ key });
	} catch {
		return false;
	}
	if (result?.err) throw new Error(SCANNER_ENRICH_VAULT_UNAVAILABLE);
	return Array.isArray(result?.data) && result.data.length > 0;
}

export async function listScannerEnrichProviders(
	specs: ScannerEnrichProviderSpec[]
): Promise<ScannerEnrichProviderInfo[]> {
	return Promise.all(
		specs.map(async (provider) => ({
			...provider,
			hasKey: await vaultHasKey(provider.envKey),
			models: scannerEnrichModels(provider.id),
		}))
	);
}

/** The provider's key value; a provider missing from `specs` is not offered and is refused. */
export async function resolveScannerEnrichProviderKey(
	specs: ScannerEnrichProviderSpec[],
	provider: ScannerEnrichProvider
): Promise<string> {
	const envKey = specs.find((item) => item.id === provider)?.envKey;
	if (!envKey) throw new Error(SCANNER_ENRICH_PROVIDER_NOT_OFFERED);
	let result: Awaited<ReturnType<typeof getSecrets>> | undefined;
	try {
		result = await getSecrets({ key: envKey }, { selectValue: true });
	} catch {
		result = undefined;
	}
	if (result?.err) throw new Error(SCANNER_ENRICH_VAULT_UNAVAILABLE);
	const rows = Array.isArray(result?.data) ? (result.data as { value?: unknown }[]) : [];
	const value = rows
		.map((row) => (typeof row.value === "string" ? row.value.trim() : ""))
		.find(Boolean);
	if (!value) throw new Error(SCANNER_ENRICH_KEY_MISSING(envKey));
	return value;
}
