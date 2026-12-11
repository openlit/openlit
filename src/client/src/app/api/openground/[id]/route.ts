import { withCurrentOrganisationPermission } from "@/lib/rbac/current";
import { getOpengroundEvaluationById } from "@/lib/platform/openground-clickhouse";
import { getCurrentUser } from "@/lib/session";
import { getDBConfigByUser } from "@/lib/db-config";
import asaw from "@/utils/asaw";
import getMessage from "@/constants/messages";

async function GETHandler(_: Request, { params: paramsPromise }: { params: Promise<{ id: string }> }) {
	const params = await paramsPromise;
	const user = await getCurrentUser();
	if (!user) {
		return Response.json({ error: getMessage().UNAUTHORIZED_USER }, { status: 401 });
	}

	const [, dbConfig] = await asaw(getDBConfigByUser(true));
	if (!dbConfig) {
		return Response.json(
			{ error: getMessage().DATABASE_CONFIG_NOT_FOUND },
			{ status: 404 }
		);
	}

	const result = await getOpengroundEvaluationById(params.id, dbConfig.id);

	if (result.err) {
		// A missing run is a 404; a failed query is a server error.
		const status = "notFound" in result && result.notFound ? 404 : 500;
		return Response.json({ error: result.err }, { status });
	}

	return Response.json(result.data);
}

export const GET = withCurrentOrganisationPermission("openground:read", GETHandler);
