jest.mock("@/lib/platform/vault", () => ({ getSecrets: jest.fn() }));

import { getSecrets } from "@/lib/platform/vault";
import {
	listScannerEnrichProviders,
	resolveScannerEnrichProviderKey,
	scannerEnrichModels,
} from "@/lib/platform/connectors/scanner/enrich-providers";
import {
	TRUSTABL_ENRICH_PROVIDERS,
	trustablEnrichProviderEnvKey,
} from "@/lib/platform/connectors/scanner/trustabl/enrich-providers";
import type { ScannerEnrichProviderSpec } from "@/lib/platform/connectors/scanner/types";
import {
	SCANNER_ENRICH_KEY_MISSING,
	SCANNER_ENRICH_PROVIDER_NOT_OFFERED,
	SCANNER_ENRICH_VAULT_UNAVAILABLE,
} from "@/constants/messages/en";

const mockGetSecrets = getSecrets as jest.Mock;

/** What an adapter's enrichProviders() returns. */
const SPECS: ScannerEnrichProviderSpec[] = [
	{ id: "anthropic", label: "Anthropic", envKey: "ANTHROPIC_API_KEY" },
	{ id: "openai", label: "OpenAI", envKey: "OPENAI_API_KEY" },
	{ id: "google", label: "Google", envKey: "GOOGLE_API_KEY" },
];

describe("enrich providers", () => {
	beforeEach(() => mockGetSecrets.mockReset());

	it("maps each provider to the env key Trustabl reads", () => {
		expect(TRUSTABL_ENRICH_PROVIDERS.map((provider) => [provider.id, provider.envKey])).toEqual([
			["anthropic", "ANTHROPIC_API_KEY"],
			["openai", "OPENAI_API_KEY"],
			["google", "GOOGLE_API_KEY"],
		]);
		expect(trustablEnrichProviderEnvKey("openai")).toBe("OPENAI_API_KEY");
		expect(trustablEnrichProviderEnvKey("cohere" as never)).toBe("");
	});

	it("lists chat models from the OpenLIT catalog", () => {
		expect(scannerEnrichModels("anthropic")).toContain("claude-haiku-4-5");
		expect(scannerEnrichModels("openai").some((model) => model.includes("embedding"))).toBe(false);
		expect(scannerEnrichModels("unknown" as never)).toEqual([]);
	});

	it("reports which keys exist without reading values", async () => {
		mockGetSecrets.mockImplementation(async ({ key }: { key: string }) => ({
			data: key === "ANTHROPIC_API_KEY" ? [{ id: "s1", key }] : [],
		}));
		const providers = await listScannerEnrichProviders(SPECS);
		expect(providers.map((provider) => [provider.id, provider.hasKey])).toEqual([
			["anthropic", true],
			["openai", false],
			["google", false],
		]);
		expect(mockGetSecrets).toHaveBeenCalledWith({ key: "ANTHROPIC_API_KEY" });
		expect(JSON.stringify(providers)).not.toContain("value");
	});

	it("treats an unreachable Vault as no key", async () => {
		mockGetSecrets.mockRejectedValue(new Error("clickhouse down"));
		const providers = await listScannerEnrichProviders(SPECS);
		expect(providers.every((provider) => provider.hasKey === false)).toBe(true);
	});

	it("lists only the providers the adapter offers", async () => {
		mockGetSecrets.mockResolvedValue({ data: [] });
		const providers = await listScannerEnrichProviders([SPECS[1]]);
		expect(providers.map((provider) => provider.id)).toEqual(["openai"]);
		await expect(listScannerEnrichProviders([])).resolves.toEqual([]);
	});

	it("resolves the key value for a run", async () => {
		mockGetSecrets.mockResolvedValue({ data: [{ key: "OPENAI_API_KEY", value: " sk-test-value " }] });
		await expect(resolveScannerEnrichProviderKey(SPECS, "openai")).resolves.toBe("sk-test-value");
		expect(mockGetSecrets).toHaveBeenCalledWith({ key: "OPENAI_API_KEY" }, { selectValue: true });
	});

	it("names the missing key", async () => {
		mockGetSecrets.mockResolvedValue({ data: [] });
		await expect(resolveScannerEnrichProviderKey(SPECS, "google")).rejects.toThrow(
			SCANNER_ENRICH_KEY_MISSING("GOOGLE_API_KEY")
		);
	});

	it("reports a Vault failure instead of a missing key", async () => {
		mockGetSecrets.mockResolvedValue({ err: "db down" });
		await expect(resolveScannerEnrichProviderKey(SPECS, "anthropic")).rejects.toThrow(
			SCANNER_ENRICH_VAULT_UNAVAILABLE
		);
		await expect(listScannerEnrichProviders(SPECS)).rejects.toThrow(SCANNER_ENRICH_VAULT_UNAVAILABLE);
	});

	it("refuses a provider the adapter does not offer without reading Vault", async () => {
		await expect(resolveScannerEnrichProviderKey([SPECS[0]], "openai")).rejects.toThrow(
			SCANNER_ENRICH_PROVIDER_NOT_OFFERED
		);
		await expect(resolveScannerEnrichProviderKey([], "anthropic")).rejects.toThrow(
			SCANNER_ENRICH_PROVIDER_NOT_OFFERED
		);
		expect(mockGetSecrets).not.toHaveBeenCalled();
	});
});
