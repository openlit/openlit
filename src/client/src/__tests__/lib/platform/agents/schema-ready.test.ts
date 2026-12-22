jest.mock("@/lib/platform/common", () => ({
	intelligenceDataCollector: jest.fn(),
}));

import { intelligenceDataCollector } from "@/lib/platform/common";
import {
	ensureAgentNameColumn,
	isMissingAgentNameColumn,
	resetAgentNameColumnCache,
	withAgentNameColumn,
} from "@/lib/platform/agents/schema-ready";

const mockedDC = intelligenceDataCollector as jest.MockedFunction<
	typeof intelligenceDataCollector
>;

beforeEach(() => {
	mockedDC.mockReset();
	resetAgentNameColumnCache();
});

describe("agent_name column readiness", () => {
	it("recognises a missing agent_name column error", () => {
		expect(
			isMissingAgentNameColumn(
				"Code: 47. DB::Exception: Missing columns: 'agent_name' while processing query (UNKNOWN_IDENTIFIER)"
			)
		).toBe(true);
		expect(
			isMissingAgentNameColumn({ message: "No such column agent_name in table" })
		).toBe(true);
		expect(isMissingAgentNameColumn("Missing columns: 'other'")).toBe(false);
		expect(isMissingAgentNameColumn(undefined)).toBe(false);
	});

	it("adds the column and retries once when a read hits an old table", async () => {
		mockedDC.mockResolvedValue({ data: [] } as any);
		const run = jest
			.fn()
			.mockResolvedValueOnce({ err: "Missing columns: 'agent_name' (UNKNOWN_IDENTIFIER)" })
			.mockResolvedValueOnce({ data: [{ ok: 1 }] });

		const res = await withAgentNameColumn(run, "db-1");

		expect(res).toEqual({ data: [{ ok: 1 }] });
		expect(run).toHaveBeenCalledTimes(2);
		const alter = (mockedDC.mock.calls[0][0] as { query: string }).query;
		expect(alter).toContain("ADD COLUMN IF NOT EXISTS agent_name String DEFAULT ''");
		expect(mockedDC.mock.calls[0][2]).toBe("db-1");
	});

	it("does not touch the schema for unrelated errors", async () => {
		const run = jest.fn().mockResolvedValue({ err: "timeout" });
		const res = await withAgentNameColumn(run, "db-1");
		expect(res).toEqual({ err: "timeout" });
		expect(run).toHaveBeenCalledTimes(1);
		expect(mockedDC).not.toHaveBeenCalled();
	});

	it("runs the ALTER once per config and retries after a failure", async () => {
		mockedDC.mockResolvedValueOnce({ err: "readonly" } as any);
		expect(await ensureAgentNameColumn("db-1")).toBe(false);
		mockedDC.mockResolvedValueOnce({ data: [] } as any);
		expect(await ensureAgentNameColumn("db-1")).toBe(true);
		expect(await ensureAgentNameColumn("db-1")).toBe(true);
		expect(mockedDC).toHaveBeenCalledTimes(2);
	});
});
