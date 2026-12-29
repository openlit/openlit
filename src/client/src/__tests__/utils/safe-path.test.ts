import { safeInternalPath } from "@/utils/safe-path";

describe("safeInternalPath", () => {
	const FALLBACK = "/telemetry?tab=traces";

	it("returns the fallback for empty / null / undefined", () => {
		expect(safeInternalPath(null, FALLBACK)).toBe(FALLBACK);
		expect(safeInternalPath(undefined, FALLBACK)).toBe(FALLBACK);
		expect(safeInternalPath("", FALLBACK)).toBe(FALLBACK);
	});

	it("rejects javascript: pseudo-URLs (the reported XSS sink)", () => {
		expect(
			safeInternalPath("javascript:fetch('/api/api-key')", FALLBACK)
		).toBe(FALLBACK);
		expect(safeInternalPath("JavaScript:alert(1)", FALLBACK)).toBe(FALLBACK);
	});

	it("rejects data: and other schemes", () => {
		expect(safeInternalPath("data:text/html,<script>1</script>", FALLBACK)).toBe(
			FALLBACK
		);
		expect(safeInternalPath("https://evil.example/phish", FALLBACK)).toBe(
			FALLBACK
		);
	});

	it("rejects protocol-relative and backslash tricks", () => {
		expect(safeInternalPath("//evil.example", FALLBACK)).toBe(FALLBACK);
		expect(safeInternalPath("/\\evil.example", FALLBACK)).toBe(FALLBACK);
	});

	it("allows same-origin, path-relative targets", () => {
		expect(safeInternalPath("/telemetry?tab=metrics", FALLBACK)).toBe(
			"/telemetry?tab=metrics"
		);
		expect(safeInternalPath("/telemetry/traces/abc?offset=25", FALLBACK)).toBe(
			"/telemetry/traces/abc?offset=25"
		);
	});
});
