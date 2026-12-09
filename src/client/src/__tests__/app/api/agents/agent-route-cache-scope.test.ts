/**
 * Agent keys hash service / environment / cluster / agent name only, so two
 * projects running the same agent share a key. Every in-process cache under
 * /api/agents/[agentKey]/** must be keyed by the request's database config,
 * or one project is served another project's cached agent data.
 */

jest.mock("@/lib/access/route-access", () => ({
	withRouteAccess: (_access: unknown, handler: unknown) => handler,
}));
jest.mock("@/helpers/server/api-key-binding", () => ({
	getVerifiedApiKeyDatabaseConfigId: jest.fn(),
}));
jest.mock("@/lib/db-config", () => ({
	getDBConfigByUser: jest.fn(),
}));
jest.mock("@/lib/platform/agents/cache", () => ({
	swr: jest.fn(async () => ({ graph: { nodes: [], edges: [] } })),
	POLICY_TOOLS: {},
	POLICY_VERSIONS: {},
	POLICY_EMPTY_GRAPH: {},
}));
jest.mock("@/lib/platform/agents", () => ({ getAgent: jest.fn() }));
jest.mock("@/lib/platform/agents/aggregate-graph", () => ({
	getAggregateGraph: jest.fn(),
}));
jest.mock("@/lib/platform/agents/version-filter", () => ({
	getVersionWindow: jest.fn(),
}));
jest.mock("@/lib/platform/agents/snapshot", () => ({
	getLatestVersion: jest.fn(),
	getVersions: jest.fn(),
	getVersion: jest.fn(),
	getVersionTimeline: jest.fn(),
	_bucketPresets: {},
}));
jest.mock("@/app/api/agents/_cache", () => ({
	withCacheHeaders: (body: unknown) => ({ status: 200, json: async () => body }),
}));

import { GET as graphGET } from "@/app/api/agents/[agentKey]/graph/route";
import { GET as toolsGET } from "@/app/api/agents/[agentKey]/tools/route";
import { GET as versionsGET } from "@/app/api/agents/[agentKey]/versions/route";
import { GET as versionGET } from "@/app/api/agents/[agentKey]/versions/[versionHash]/route";
import { GET as timelineGET } from "@/app/api/agents/[agentKey]/versions/timeline/route";
import { getVerifiedApiKeyDatabaseConfigId } from "@/helpers/server/api-key-binding";
import { getDBConfigByUser } from "@/lib/db-config";
import { swr } from "@/lib/platform/agents/cache";

(globalThis as unknown as { Response: { json: unknown } }).Response = {
	json: (body: unknown, init?: ResponseInit) => ({
		status: init?.status ?? 200,
		json: async () => body,
	}),
};

const mockedApiKey = getVerifiedApiKeyDatabaseConfigId as jest.Mock;
const mockedUserConfig = getDBConfigByUser as jest.Mock;
const mockedSwr = swr as jest.Mock;

type Handler = (req: Request, ctx: { params: Promise<any> }) => Promise<any>;

const routes: Array<[string, Handler, Record<string, string>]> = [
	["graph", graphGET as Handler, { agentKey: "abc123" }],
	["tools", toolsGET as Handler, { agentKey: "abc123" }],
	["versions", versionsGET as Handler, { agentKey: "abc123" }],
	["version", versionGET as Handler, { agentKey: "abc123", versionHash: "v1" }],
	["timeline", timelineGET as Handler, { agentKey: "abc123" }],
];

function call(handler: Handler, params: Record<string, string>) {
	return handler(
		{ url: "http://localhost/api/agents/abc123/x" } as Request,
		{ params: Promise.resolve(params) }
	);
}

beforeEach(() => {
	mockedApiKey.mockReset().mockResolvedValue(null);
	mockedUserConfig.mockReset();
	mockedSwr.mockClear();
});

describe.each(routes)("%s route cache", (_name, handler, params) => {
	it("keys the cache by the request's database config", async () => {
		mockedUserConfig.mockResolvedValueOnce({ id: "project-a-db" });
		await call(handler, params);
		mockedUserConfig.mockResolvedValueOnce({ id: "project-b-db" });
		await call(handler, params);

		const [keyA, keyB] = mockedSwr.mock.calls.map((c) => c[0] as string);
		expect(keyA).toContain("project-a-db");
		expect(keyB).toContain("project-b-db");
		expect(keyA).not.toEqual(keyB);
	});

	it("uses the API key's bound config when present", async () => {
		mockedApiKey.mockResolvedValueOnce("bound-db");
		await call(handler, params);

		expect(mockedSwr.mock.calls[0][0]).toContain("bound-db");
		expect(mockedUserConfig).not.toHaveBeenCalled();
	});

	it("returns 404 without touching the cache when no config resolves", async () => {
		mockedUserConfig.mockResolvedValueOnce(null);
		const res = await call(handler, params);

		expect(res.status).toBe(404);
		expect(mockedSwr).not.toHaveBeenCalled();
	});
});
