import { POLICY_VERSIONS, swr } from "@/lib/platform/agents/cache";
import { getVersions } from "@/lib/platform/agents/snapshot";
import { withCacheHeaders } from "../../_cache";
import { withRouteAccess } from "@/lib/access/route-access";
import { requestDbConfigId } from "../../_db-config";

async function GETHandler(
	request: Request,
	{ params }: { params: Promise<{ agentKey: string }> }
) {
	const { agentKey } = await params;
	const url = new URL(request.url);
	const limitRaw = url.searchParams.get("limit");
	const limit = limitRaw ? Math.max(1, Math.min(Number(limitRaw), 200)) : 50;

	const dbConfigId = await requestDbConfigId(request);
	if (!dbConfigId) {
		return Response.json({ error: "Agent not found" }, { status: 404 });
	}
	const cacheKey = `agents:versions:${dbConfigId}:${agentKey}:${limit}`;
	const versions = await swr(cacheKey, POLICY_VERSIONS, () =>
		getVersions(agentKey, limit)
	);
	return withCacheHeaders({ data: versions }, "versions");
}

export const GET = withRouteAccess("observability.read", GETHandler, { requireDbConfig: true });
