import type { GenerationHealthChip } from "@/lib/platform/generation-health/classify";

export type OPERATION_TYPE = "llm" | "vectordb";

/**
 * Server-resolved description of an agent version used to scope analytics
 * to a single version's traffic. Hybrid mode: traces emitted by SDKs that
 * stamp `openlit.agent.version_hash` are matched by attribute, older traces
 * are matched by the version's [first_seen, last_seen] window so historical
 * data still resolves.
 */
export interface VersionFilter {
	versionHash: string;
	firstSeen: string;
	lastSeen: string;
	hasAttributeSpans: boolean;
}

/**
 * Named-agent scope locked on the filter store by the agent detail page of a
 * service split into several agents (`gen_ai.agent.name`). Queries keep only
 * the spans whose trace belongs to the agent, in its environment and cluster.
 * The service itself is still locked through `serviceNames`.
 */
export interface AgentScopeFilter {
	agentName: string;
	environment?: string;
	clusterId?: string;
}

export type FilterWhereConditionType = {
	timeLimit: {
		start: Date | string;
		end: Date | string;
		type: string;
	};
	offset?: number;
	limit?: number;
	selectedConfig?: Partial<{
		providers: string[];
		maxCost: number;
		models: string[];
		traceTypes: string[];
		applicationNames: string[];
		serviceNames: string[];
		/** UI ComboDropdown key — same semantics as serviceNames for ServiceName WHERE. */
		services: string[];
		spanNames: string[];
		environments: string[];
		customFilters: { attributeType: string; key: string; value: string }[];
		/**
		 * Truncation / refusal / empty-completion / silent-model-swap chips.
		 * ClickHouse evaluates this in SQL; other trace adapters sample full
		 * traces and apply the same classifier.
		 */
		generationHealth: GenerationHealthChip[];
		/**
		 * Stuck-agent loop chip. ClickHouse groups tool spans by conversation
		 * / session / trace; other adapters sample full traces and apply the
		 * same classifier.
		 */
		agentLoop: boolean;
		/** Span content search. Only list and count queries apply it. */
		search: string;
		/**
		 * Version filter for agent-scoped views. When set, queries are scoped
		 * to spans matching the version's hash attribute and/or the version's
		 * first_seen/last_seen window (hybrid mode handles spans emitted by
		 * SDKs that don't yet stamp `openlit.agent.version_hash`).
		 */
		versionFilter: VersionFilter;
		/** Named-agent scope for agent-scoped views of a split service. */
		agentScope: AgentScopeFilter | null;
	}>;
	notOrEmpty?: { key: string }[];
	notEmpty?: { key: string }[];
	statusCode?: string[];
	operationType?: OPERATION_TYPE;
};
