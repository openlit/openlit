const mockRows = new Map<string, { id: string; metadata: string }>();

function pause(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

jest.mock("@/lib/prisma", () => ({
	__esModule: true,
	default: {
		connectorInstance: {
			// The pauses widen the read-modify-write window so an unserialized
			// writer would overwrite the other one's key.
			findFirst: jest.fn(async ({ where }: { where: { id: string } }) => {
				const row = mockRows.get(where.id);
				await pause(5);
				return row ? { ...row } : null;
			}),
			// Conditional write: only lands when the stored metadata is still the one read.
			updateMany: jest.fn(
				async ({ where, data }: { where: { id: string; metadata?: string }; data: { metadata: string } }) => {
					await pause(5);
					const row = mockRows.get(where.id);
					if (!row || (where.metadata !== undefined && row.metadata !== where.metadata)) return { count: 0 };
					mockRows.set(where.id, { ...row, ...data });
					return { count: 1 };
				}
			),
		},
	},
}));

import { updateScannerMetadata } from "@/lib/platform/connectors/scanner/metadata";
import { SCANNER_METADATA_CONFLICT } from "@/constants/messages/en";

describe("updateScannerMetadata", () => {
	beforeEach(() => {
		mockRows.clear();
		mockRows.set("scanner:1", { id: "scanner:1", metadata: JSON.stringify({ category: "scanner" }) });
	});

	it("serializes concurrent updates so both keys survive", async () => {
		await Promise.all([
			updateScannerMetadata("scanner:1", (metadata) => ({ ...metadata, jobs: [1] })),
			updateScannerMetadata("scanner:1", (metadata) => ({ ...metadata, featureRuns: [2] })),
		]);
		expect(JSON.parse(mockRows.get("scanner:1")!.metadata)).toEqual({
			category: "scanner",
			jobs: [1],
			featureRuns: [2],
		});
	});

	it("keeps both keys when another server process writes at the same time", async () => {
		let otherProcess!: typeof import("@/lib/platform/connectors/scanner/metadata");
		jest.isolateModules(() => {
			otherProcess = require("@/lib/platform/connectors/scanner/metadata");
		});
		const updateMany = jest.requireMock("@/lib/prisma").default.connectorInstance.updateMany as jest.Mock;
		const writesBefore = updateMany.mock.calls.length;
		await Promise.all([
			updateScannerMetadata("scanner:1", (metadata) => ({ ...metadata, jobs: [1] })),
			otherProcess.updateScannerMetadata("scanner:1", (metadata) => ({ ...metadata, featureRuns: [2] })),
		]);
		// Two writes plus at least one retry after the conflicting one was refused.
		expect(updateMany.mock.calls.length - writesBefore).toBeGreaterThanOrEqual(3);
		expect(JSON.parse(mockRows.get("scanner:1")!.metadata)).toEqual({
			category: "scanner",
			jobs: [1],
			featureRuns: [2],
		});
	});

	it("gives up after repeated conflicting writes", async () => {
		const updateMany = jest.requireMock("@/lib/prisma").default.connectorInstance.updateMany as jest.Mock;
		const conditionalWrite = updateMany.getMockImplementation();
		updateMany.mockImplementation(async () => ({ count: 0 }));
		const writesBefore = updateMany.mock.calls.length;
		try {
			await expect(
				updateScannerMetadata("scanner:1", (metadata) => ({ ...metadata, jobs: [1] }))
			).rejects.toThrow(SCANNER_METADATA_CONFLICT);
			expect(updateMany.mock.calls.length - writesBefore).toBe(5);
		} finally {
			updateMany.mockImplementation(conditionalWrite);
		}
	});

	it("returns null for a missing connector", async () => {
		await expect(updateScannerMetadata("scanner:missing", (metadata) => metadata)).resolves.toBeNull();
	});

	it("keeps the queue going after an update throws", async () => {
		await expect(
			updateScannerMetadata("scanner:1", () => {
				throw new Error("boom");
			})
		).rejects.toThrow("boom");
		await updateScannerMetadata("scanner:1", (metadata) => ({ ...metadata, ok: true }));
		expect(JSON.parse(mockRows.get("scanner:1")!.metadata).ok).toBe(true);
	});
});
