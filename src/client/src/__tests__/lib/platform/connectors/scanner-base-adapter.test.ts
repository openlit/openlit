import { BaseScannerAdapter } from "@/lib/platform/connectors/scanner/base-adapter";
import { UnsupportedScannerCapabilityError, type ScannerAdapter } from "@/lib/platform/connectors/scanner/types";

describe("BaseScannerAdapter.enrich", () => {
	class MinimalAdapter extends BaseScannerAdapter {
		readonly type = "minimal";
		capabilities() {
			return { install: false, scan: true, listFindings: true };
		}
		async healthCheck() {
			return { ok: true };
		}
	}

	it("gives no defaults for the optional Enrich rules", () => {
		const adapter: ScannerAdapter = new MinimalAdapter({ type: "minimal", id: "scanner:1", settings: {}, name: "m" });
		expect(adapter.enrichProviders).toBeUndefined();
		expect(adapter.isSecretFinding).toBeUndefined();
		expect(adapter.isRuntimeInstalled).toBeUndefined();
	});

	it("rejects enrich on an adapter that does not declare it", async () => {
		const adapter = new MinimalAdapter({ type: "minimal", id: "scanner:1", settings: {}, name: "m" });
		await expect(adapter.enrich({} as never)).rejects.toBeInstanceOf(UnsupportedScannerCapabilityError);
	});
});
