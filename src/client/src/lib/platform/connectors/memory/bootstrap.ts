/**
 * Adapter bootstrap for CE memory connectors: Claude, Cognee, LangGraph, Letta, Mem0, MemCode, Supermemory, Synap, and Zep.
 * Enterprise builds may contribute additional factories through the
 * neutral extension hook.
 */

import { getExternalMemoryAdapters } from "./enterprise";
import { claudeAdapterFactory } from "./claude/adapter";
import { langgraphAdapterFactory } from "./langgraph/adapter";
import { lettaAdapterFactory } from "./letta/adapter";
import { mem0AdapterFactory } from "./mem0/adapter";
import { memcodeAdapterFactory } from "./memcode/adapter";
import {
	hasMemoryAdapterFactory,
	registerMemoryAdapterFactory,
} from "./registry";
import { zepAdapterFactory } from "./zep/adapter";
import { cogneeAdapterFactory } from "./cognee/adapter";
import { supermemoryAdapterFactory } from "./supermemory/adapter";
import { synapAdapterFactory } from "./synap/adapter";
import { registerMemoryConnectorTypes } from "./index";

const VENDOR_FACTORIES = [
	claudeAdapterFactory,
	langgraphAdapterFactory,
	lettaAdapterFactory,
	mem0AdapterFactory,
	memcodeAdapterFactory,
	zepAdapterFactory,
	cogneeAdapterFactory,
	supermemoryAdapterFactory,
	synapAdapterFactory,
];

let registered = false;

/**
 * Register CE (+ external) memory adapter factories.
 *
 * Re-registers when the registry Map is empty even if this module previously
 * marked itself registered, matching datasource bootstrap HMR behaviour.
 */
export function ensureMemoryAdaptersRegistered(): void {
	if (
		registered &&
		hasMemoryAdapterFactory("claude") &&
		hasMemoryAdapterFactory("langgraph") &&
		hasMemoryAdapterFactory("letta") &&
		hasMemoryAdapterFactory("mem0") &&
		hasMemoryAdapterFactory("memcode") &&
		hasMemoryAdapterFactory("zep") &&
		hasMemoryAdapterFactory("cognee") &&
		hasMemoryAdapterFactory("supermemory") &&
		hasMemoryAdapterFactory("synap")
	) {
		return;
	}
	registered = true;
	for (const factory of VENDOR_FACTORIES) {
		registerMemoryAdapterFactory(factory);
	}
	for (const factory of getExternalMemoryAdapters()) {
		registerMemoryAdapterFactory(factory);
	}
	registerMemoryConnectorTypes();
}

/** Test-only: allow re-registration. */
export function __resetMemoryBootstrapForTests(): void {
	registered = false;
}
