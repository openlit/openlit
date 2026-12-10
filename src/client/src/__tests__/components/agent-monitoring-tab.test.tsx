import { fireEvent, render, screen } from "@testing-library/react";
import { useRootStore } from "@/store";
import getMessage from "@/constants/messages";

jest.mock("@/components/(playground)/observability/signal-list", () => ({
	__esModule: true,
	default: ({ config }: { config: { key: string } }) => (
		<div data-testid="signal-list">{config.key}</div>
	),
}));

import AgentMonitoringTab from "@/components/(playground)/agents/agent-monitoring-tab";

const NOTE = getMessage().AGENTS_METRICS_SERVICE_WIDE_NOTE("support-bot");

function lock(selectedConfig: Record<string, unknown>) {
	useRootStore
		.getState()
		.filter.updateFilter("selectedConfig", selectedConfig, { clearFilter: true });
}

describe("AgentMonitoringTab", () => {
	it("says metrics cover the whole service under a named agent", () => {
		lock({ serviceNames: ["support-bot"], agentScope: { agentName: "triage" } });
		render(<AgentMonitoringTab />);

		expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
		fireEvent.click(screen.getByText(getMessage().OBSERVABILITY_METRICS));

		expect(screen.getByTestId("signal-list")).toHaveTextContent("metrics");
		expect(screen.getByText(NOTE)).toBeInTheDocument();
		// The named-agent scope survives the signal switch.
		expect(useRootStore.getState().filter.details.selectedConfig?.agentScope).toEqual({
			agentName: "triage",
		});
	});

	it("shows no note for a service-level agent", () => {
		lock({ serviceNames: ["support-bot"] });
		render(<AgentMonitoringTab />);
		fireEvent.click(screen.getByText(getMessage().OBSERVABILITY_METRICS));

		expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
	});
});
