import { BaseScannerAdapter } from "@/lib/platform/connectors/scanner/base-adapter";
import { UnsupportedScannerCapabilityError } from "@/lib/platform/connectors/scanner/types";

describe("BaseScannerAdapter.enrich", () => {
	class MinimalAdapter extends BaseScannerAdapter {
		readonly type = "minimal";
		capabilities() {
			return { install: false, scan: false, listFindings: false, enrich: false };
		}
		async healthCheck() {
			return { ok: true };
		}
	}

	it("throws an unsupported capability error", async () => {
		const adapter = new MinimalAdapter({ type: "minimal", id: "scanner:1", settings: {}, name: "m" });
		await expect(adapter.enrich({} as never)).rejects.toBeInstanceOf(UnsupportedScannerCapabilityError);
	});
});
