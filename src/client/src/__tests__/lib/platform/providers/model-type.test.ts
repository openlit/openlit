import { isChatModel } from "@/lib/platform/providers/model-type";

describe("isChatModel", () => {
	it("treats chat and untyped (legacy) models as chat", () => {
		expect(isChatModel({ modelType: "chat" })).toBe(true);
		expect(isChatModel({})).toBe(true);
		expect(isChatModel({ modelType: null })).toBe(true);
	});

	it("excludes media and embedding models from chat pickers", () => {
		for (const modelType of ["images", "videos", "audio", "embeddings"]) {
			expect(isChatModel({ modelType })).toBe(false);
		}
	});
});
