/**
 * @jest-environment node
 */
jest.mock("@/lib/platform/manage-dashboard/board", () => ({
	getBoardLayout: jest.fn(),
}));
jest.mock("@/lib/platform/manage-dashboard/board-format", () => ({
	toExportDashboardPayload: jest.fn((data) => data),
}));
jest.mock("@/lib/posthog", () => ({
	__esModule: true,
	default: { fireEvent: jest.fn() },
}));

import { GET } from "@/app/api/manage-dashboard/board/[id]/layout/export/route";
import { getBoardLayout } from "@/lib/platform/manage-dashboard/board";

async function exportBoard(title: string) {
	(getBoardLayout as jest.Mock).mockResolvedValue({ data: { title } });
	const res = await GET({} as any, { params: { id: "board-1" } });
	return { res, disposition: res.headers.get("Content-Disposition") };
}

describe("dashboard layout export", () => {
	// jest.setup.ts swaps in a header-less Response stub; restore the real one,
	// which rejects header values that are not ByteStrings.
	const stubResponse = globalThis.Response;
	beforeAll(async () => {
		globalThis.Response = (await fetch("data:,"))
			.constructor as typeof Response;
	});
	afterAll(() => {
		globalThis.Response = stubResponse;
	});

	it("exports a board whose title is outside Latin-1", async () => {
		const { res, disposition } = await exportBoard("Costs – 東京 🚀");

		expect(res.status).toBe(200);
		expect(disposition).toBe(
			`attachment; filename="openlit-dashboard-Costs _ __ _-layout.json"; filename*=UTF-8''openlit-dashboard-Costs%20%E2%80%93%20%E6%9D%B1%E4%BA%AC%20%F0%9F%9A%80-layout.json`
		);
	});

	it("keeps quotes and separators inside the file name", async () => {
		const { disposition } = await exportBoard(`Bob's "LLM"; (v2)*`);

		expect(disposition).toBe(
			`attachment; filename="openlit-dashboard-Bob's _LLM_; (v2)*-layout.json"; filename*=UTF-8''openlit-dashboard-Bob%27s%20%22LLM%22%3B%20%28v2%29%2A-layout.json`
		);
	});
});
