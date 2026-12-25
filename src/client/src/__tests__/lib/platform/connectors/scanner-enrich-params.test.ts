import {
	SCANNER_ENRICH_PROVIDER_IDS,
	isScannerEnrichRunId,
	isScannerEnrichRunNotFound,
	parseScannerEnrichInput,
	scannerFindingKey,
} from "@/lib/platform/connectors/scanner/enrich-params";
import {
	TRUSTABL_ENRICH_PROVIDERS,
	isTrustablSecretFinding,
} from "@/lib/platform/connectors/scanner/trustabl/enrich-providers";
import {
	SCANNER_ENRICH_ATTEMPTS_INVALID,
	SCANNER_ENRICH_FINDING_INVALID,
	SCANNER_ENRICH_MODEL_INVALID,
	SCANNER_ENRICH_PROVIDER_INVALID,
	SCANNER_ENRICH_PROVIDER_LABEL_ANTHROPIC,
	SCANNER_ENRICH_PROVIDER_LABEL_GOOGLE,
	SCANNER_ENRICH_PROVIDER_LABEL_OPENAI,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_JOB_ID_INVALID,
	SCANNER_REF_INVALID,
} from "@/constants/messages/en";

const valid = { jobId: "job:abc-123", alertNumber: 4, provider: "anthropic" };

describe("parseScannerEnrichInput", () => {
	it("applies defaults", () => {
		expect(parseScannerEnrichInput(valid)).toEqual({
			jobId: "job:abc-123",
			alertNumber: 4,
			provider: "anthropic",
			model: undefined,
			attempts: 1,
			recheck: true,
			baseRef: undefined,
		});
	});

	it("keeps explicit options", () => {
		expect(
			parseScannerEnrichInput({
				...valid,
				provider: "google",
				model: " gemini-2.5-pro ",
				attempts: 2,
				recheck: false,
				baseRef: "release/1.2",
			})
		).toEqual({
			jobId: "job:abc-123",
			alertNumber: 4,
			provider: "google",
			model: "gemini-2.5-pro",
			attempts: 2,
			recheck: false,
			baseRef: "release/1.2",
		});
	});

	it("treats an empty model as the Trustabl default", () => {
		expect(parseScannerEnrichInput({ ...valid, model: "" }).model).toBeUndefined();
	});

	it.each([
		[{ ...valid, jobId: "nope" }, SCANNER_JOB_ID_INVALID],
		[{ ...valid, alertNumber: 0 }, SCANNER_ENRICH_FINDING_INVALID],
		[{ ...valid, alertNumber: 1.5 }, SCANNER_ENRICH_FINDING_INVALID],
		[{ ...valid, alertNumber: "4" }, SCANNER_ENRICH_FINDING_INVALID],
		[{ ...valid, alertNumber: 10_001 }, SCANNER_ENRICH_FINDING_INVALID],
		[{ ...valid, provider: "mistral" }, SCANNER_ENRICH_PROVIDER_INVALID],
		[{ ...valid, model: "gpt 4; rm -rf" }, SCANNER_ENRICH_MODEL_INVALID],
		[{ ...valid, model: "x".repeat(101) }, SCANNER_ENRICH_MODEL_INVALID],
		[{ ...valid, attempts: 3 }, SCANNER_ENRICH_ATTEMPTS_INVALID],
		[{ ...valid, attempts: 0 }, SCANNER_ENRICH_ATTEMPTS_INVALID],
		[{ ...valid, baseRef: "main; id" }, SCANNER_REF_INVALID],
	])("rejects %p", (body, message) => {
		expect(() => parseScannerEnrichInput(body as Record<string, unknown>)).toThrow(message);
	});
});

describe("isScannerEnrichRunId", () => {
	it("accepts enrich run ids only", () => {
		expect(isScannerEnrichRunId("enrich:4f0e-a1")).toBe(true);
		expect(isScannerEnrichRunId("job:4f0e")).toBe(false);
		expect(isScannerEnrichRunId("enrich:../x")).toBe(false);
	});
});

describe("isScannerEnrichRunNotFound", () => {
	it("matches the thrown error and the string asaw turns it into", () => {
		expect(isScannerEnrichRunNotFound(new Error(SCANNER_ENRICH_RUN_NOT_FOUND))).toBe(true);
		expect(isScannerEnrichRunNotFound(`Error: ${SCANNER_ENRICH_RUN_NOT_FOUND}`)).toBe(true);
		expect(isScannerEnrichRunNotFound(SCANNER_ENRICH_RUN_NOT_FOUND)).toBe(true);
	});

	it("does not match other failures", () => {
		expect(isScannerEnrichRunNotFound(null)).toBe(false);
		expect(isScannerEnrichRunNotFound("Error: database is locked")).toBe(false);
		expect(isScannerEnrichRunNotFound(new Error("database is locked"))).toBe(false);
		expect(isScannerEnrichRunNotFound(`Error: x ${SCANNER_ENRICH_RUN_NOT_FOUND}`)).toBe(false);
	});
});

describe("SCANNER_ENRICH_PROVIDER_IDS", () => {
	it("lists every provider id the contract knows", () => {
		expect(SCANNER_ENRICH_PROVIDER_IDS).toEqual(["anthropic", "openai", "google"]);
	});
});

describe("scannerFindingKey", () => {
	it("joins rule, path, tool and scope, leaving out the line", () => {
		expect(scannerFindingKey({ ruleId: "R-1", path: "a.py", toolName: "t", scope: "agent" })).toBe("R-1|a.py|t|agent");
		expect(scannerFindingKey({ ruleId: "R-1" })).toBe("R-1|||");
	});
});

describe("TRUSTABL_ENRICH_PROVIDERS", () => {
	it("takes its labels from the messages file", () => {
		expect(TRUSTABL_ENRICH_PROVIDERS.map((provider) => provider.label)).toEqual([
			SCANNER_ENRICH_PROVIDER_LABEL_ANTHROPIC,
			SCANNER_ENRICH_PROVIDER_LABEL_OPENAI,
			SCANNER_ENRICH_PROVIDER_LABEL_GOOGLE,
		]);
	});
});

describe("isTrustablSecretFinding", () => {
	it("treats SECRET- rules as secret findings", () => {
		expect(isTrustablSecretFinding({ ruleId: "SECRET-ENV-001" })).toBe(true);
		expect(isTrustablSecretFinding({ ruleId: "secret-x" })).toBe(true);
		expect(isTrustablSecretFinding({ ruleId: "CSDK-101" })).toBe(false);
		expect(isTrustablSecretFinding({ ruleId: "" })).toBe(false);
	});
});
