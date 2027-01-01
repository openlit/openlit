/**
 * Trustabl Enrich rules: the LLM providers `trustabl enrich` supports, the env
 * var it reads each provider's key from, and which findings are secrets.
 */

import {
	SCANNER_ENRICH_PROVIDER_LABEL_ANTHROPIC,
	SCANNER_ENRICH_PROVIDER_LABEL_GOOGLE,
	SCANNER_ENRICH_PROVIDER_LABEL_OPENAI,
} from "@/constants/messages/en";
import type { ScannerEnrichProvider, ScannerEnrichProviderSpec, ScannerFinding } from "../types";

export const TRUSTABL_ENRICH_PROVIDERS: ScannerEnrichProviderSpec[] = [
	{ id: "anthropic", label: SCANNER_ENRICH_PROVIDER_LABEL_ANTHROPIC, envKey: "ANTHROPIC_API_KEY" },
	{ id: "openai", label: SCANNER_ENRICH_PROVIDER_LABEL_OPENAI, envKey: "OPENAI_API_KEY" },
	{ id: "google", label: SCANNER_ENRICH_PROVIDER_LABEL_GOOGLE, envKey: "GOOGLE_API_KEY" },
];

export function trustablEnrichProviderEnvKey(provider: ScannerEnrichProvider): string {
	return TRUSTABL_ENRICH_PROVIDERS.find((item) => item.id === provider)?.envKey || "";
}

/** Trustabl secret findings (`SECRET-*`): Enrich would send the secret to the model provider. */
export function isTrustablSecretFinding(finding: Pick<ScannerFinding, "ruleId">): boolean {
	return /^SECRET-/i.test(finding.ruleId);
}
