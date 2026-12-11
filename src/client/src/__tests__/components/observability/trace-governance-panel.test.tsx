import React from "react";
import { render, screen } from "@testing-library/react";
import TraceGovernancePanel from "@/components/(playground)/observability/trace-governance-panel";

let durationMs = 0;

jest.mock("@/utils/hooks/useFetchWrapper", () => {
	const fireRequest = jest.fn();
	const reset = jest.fn();
	return () => ({
		fireRequest,
		reset,
		isLoading: false,
		data: {
			report: {
				risk_level: "none",
				finding_count: 0,
				rule_match_count: 0,
				security: [],
				evaluations: [],
				rules: [],
				harness: {
					span_count: 1,
					tool_call_count: 0,
					error_count: 0,
					total_cost_usd: 0,
					total_tokens: 0,
					total_duration_ms: durationMs,
				},
			},
		},
	});
});
jest.mock("posthog-js/react", () => ({ usePostHog: () => null }));
jest.mock("@/store", () => ({ useRootStore: () => "default" }));
jest.mock("@/components/(playground)/chat/ask-otter-panel", () => () => null);

describe("TraceGovernancePanel duration", () => {
	it.each([
		[59_940, "59.9s"],
		[59_960, "1m 0s"],
		[119_400, "1m 59s"],
		[119_600, "2m 0s"],
	])("formats %i ms as %s", (ms, expected) => {
		durationMs = ms;
		render(<TraceGovernancePanel hierarchySpanId="span-1" />);
		expect(screen.getByText(expected)).toBeInTheDocument();
	});
});
