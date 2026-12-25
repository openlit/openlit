import { ensureAdaptersRegistered, __resetBootstrapForTests } from "@/lib/platform/connectors/datasource/bootstrap";
import { ensureMemoryAdaptersRegistered, __resetMemoryBootstrapForTests } from "@/lib/platform/connectors/memory/bootstrap";
import { __resetRegistryForTests, getAdapterFactory, listSourceTypeDescriptors } from "@/lib/platform/connectors/datasource/registry";
import { __resetMemoryRegistryForTests, hasMemoryAdapterFactory } from "@/lib/platform/connectors/memory/registry";
import { __resetConnectorRegistryForTests, listConnectorTypes } from "@/lib/platform/connectors/registry";
import { connectorIconPath } from "@/lib/platform/connectors/icons";

jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn() }));

describe("connector coverage", () => {
	afterEach(() => {
		__resetBootstrapForTests();
		__resetRegistryForTests();
		__resetMemoryBootstrapForTests();
		__resetMemoryRegistryForTests();
		__resetConnectorRegistryForTests();
	});

	it("exposes every atomic collector through the adapter and connector registries", () => {
		ensureAdaptersRegistered();
		const descriptors = listSourceTypeDescriptors();
		const connectorTypes = listConnectorTypes("datasource");

		expect(descriptors.length).toBeGreaterThanOrEqual(3);
		for (const descriptor of descriptors) {
			expect(getAdapterFactory(descriptor.type)).toBeDefined();
			expect(descriptor.declaredSignals.length).toBeGreaterThan(0);
			expect(new Set(descriptor.configFields.map((field) => field.key)).size).toBe(
				descriptor.configFields.length
			);
		}

		const registeredTypes = new Set(connectorTypes.map((descriptor) => descriptor.type));
		for (const descriptor of descriptors) expect(registeredTypes.has(descriptor.type)).toBe(true);
	});

	it("exposes memory connectors through the adapter and connector registries", () => {
		ensureMemoryAdaptersRegistered();
		expect(hasMemoryAdapterFactory("claude")).toBe(true);
		expect(hasMemoryAdapterFactory("langgraph")).toBe(true);
		expect(hasMemoryAdapterFactory("letta")).toBe(true);
		expect(hasMemoryAdapterFactory("mem0")).toBe(true);
		expect(hasMemoryAdapterFactory("memcode")).toBe(true);
		expect(hasMemoryAdapterFactory("zep")).toBe(true);
		expect(hasMemoryAdapterFactory("cognee")).toBe(true);
		expect(hasMemoryAdapterFactory("supermemory")).toBe(true);
		expect(hasMemoryAdapterFactory("synap")).toBe(true);
		expect(listConnectorTypes("memory").map((item) => item.type).sort()).toEqual([
			"claude",
			"cognee",
			"langgraph",
			"letta",
			"mem0",
			"memcode",
			"supermemory",
			"synap",
			"zep",
		]);
	});

	it("maps memory vendors to local brand assets", () => {
		expect(connectorIconPath("claude")).toBe("/images/connectors/claude.svg");
		expect(connectorIconPath("langgraph")).toBe("/images/connectors/langgraph.svg");
		expect(connectorIconPath("letta")).toBe("/images/connectors/letta.svg");
		expect(connectorIconPath("mem0")).toBe("/images/connectors/mem0.svg");
		expect(connectorIconPath("memcode")).toBe("/images/connectors/memcode.png");
		expect(connectorIconPath("zep")).toBe("/images/connectors/zep.svg");
		expect(connectorIconPath("cognee")).toBe("/images/connectors/cognee.svg");
		expect(connectorIconPath("supermemory")).toBe("/images/connectors/supermemory.svg");
		expect(connectorIconPath("synap")).toBe("/images/connectors/synap.svg");
	});
});
