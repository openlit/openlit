import { POLICY_VERSIONS, swr } from "@/lib/platform/agents/cache";
import { getVersion } from "@/lib/platform/agents/snapshot";
import { withCacheHeaders } from "../../../_cache";
import { withRouteAccess } from "@/lib/access/route-access";
import { requestDbConfigId } from "../../../_db-config";

async function GETHandler(
	request: Request,
	{
		params,
	}: {
		params: Promise<{ agentKey: string; versionHash: string }>;
	}
) {
	const { agentKey, versionHash } = await params;
	const dbConfigId = await requestDbConfigId(request);
	if (!dbConfigId) {
		return Response.json({ error: "Version not found" }, { status: 404 });
	}
	const cacheKey = `agents:version:${dbConfigId}:${agentKey}:${versionHash}`;
	const version = await swr(cacheKey, POLICY_VERSIONS, () =>
		getVersion(agentKey, versionHash)
	);
	if (!version) {
		return Response.json({ error: "Version not found" }, { status: 404 });
	}
	return withCacheHeaders({ data: version }, "versions");
}

export const GET = withRouteAccess("observability.read", GETHandler, { requireDbConfig: true });
