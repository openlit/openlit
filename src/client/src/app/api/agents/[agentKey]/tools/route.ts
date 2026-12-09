import { POLICY_TOOLS, swr } from "@/lib/platform/agents/cache";
import { getLatestVersion } from "@/lib/platform/agents/snapshot";
import { withCacheHeaders } from "../../_cache";
import { withRouteAccess } from "@/lib/access/route-access";
import { requestDbConfigId } from "../../_db-config";

async function GETHandler(
	request: Request,
	{ params }: { params: Promise<{ agentKey: string }> }
) {
	const { agentKey } = await params;
	const dbConfigId = await requestDbConfigId(request);
	if (!dbConfigId) {
		return Response.json({ error: "Agent not found" }, { status: 404 });
	}
	const cacheKey = `agents:tools:${dbConfigId}:${agentKey}`;
	const tools = await swr(cacheKey, POLICY_TOOLS, async () => {
		const version = await getLatestVersion(agentKey);
		return version?.tools || [];
	});
	return withCacheHeaders({ data: tools }, "versions");
}

export const GET = withRouteAccess("observability.read", GETHandler, { requireDbConfig: true });
