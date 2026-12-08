import { useRootStore } from "@/store";
import type { RootStore } from "@/types/store/root";
import type { OptimisticIntent, Feature } from "@/types/store/agents-instrumentation";

export const getAgentIntents = (state: RootStore) =>
	state.agentsInstrumentation.intents;

export const getSetAgentIntent = (state: RootStore) =>
	state.agentsInstrumentation.setIntent;

export const getClearAgentIntent = (state: RootStore) =>
	state.agentsInstrumentation.clearIntent;

export const getPruneExpiredAgentIntents = (state: RootStore) =>
	state.agentsInstrumentation.pruneExpired;

/** Prefix of intent keys shared by every agent row of one workload. */
export const WORKLOAD_INTENT_PREFIX = "workload:";

/**
 * Keys an optimistic intent is stored under: the row's own agent_key, plus a
 * key shared by every row of the same controller workload. Several named
 * agents can run in one process; a Stop or Enable started from one of them
 * must show as pending on its siblings too.
 */
export function agentIntentKeys(agent: {
	agent_key: string;
	controller_service_id?: string | null;
}): string[] {
	return agent.controller_service_id
		? [agent.agent_key, `${WORKLOAD_INTENT_PREFIX}${agent.controller_service_id}`]
		: [agent.agent_key];
}

/**
 * Returns the optimistic intent for `(agentKey, feature)` or `null`, falling
 * back to the workload-wide intent when `controllerServiceId` is given. Live
 * subscription — callers re-render on any change to the underlying map.
 */
export function useAgentIntent(
	agentKey: string,
	feature: Feature,
	controllerServiceId?: string | null
): OptimisticIntent | null {
	return useRootStore((state) => {
		const intents = state.agentsInstrumentation.intents;
		const own = intents[agentKey]?.[feature];
		if (own) return own;
		if (!controllerServiceId) return null;
		return (
			intents[`${WORKLOAD_INTENT_PREFIX}${controllerServiceId}`]?.[feature] ||
			null
		);
	});
}
