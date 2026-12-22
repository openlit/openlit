import { getVerifiedApiKeyDatabaseConfigId } from "@/helpers/server/api-key-binding";
import { getDBConfigByUser } from "@/lib/db-config";
import asaw from "@/utils/asaw";

/**
 * Database config an agents read request is served from: the API key's bound
 * config, otherwise the signed-in user's current one.
 *
 * Agent keys are derived from service / environment / cluster / agent name
 * only, so two projects running the same agent share a key. Every
 * in-process cache under `/api/agents/[agentKey]/**` must therefore be keyed
 * by this id (and its loader must read from it), or one project could be
 * served another project's cached agent data.
 */
export async function requestDbConfigId(request: Request): Promise<string | null> {
	const apiKeyConfigId = await getVerifiedApiKeyDatabaseConfigId(request);
	if (apiKeyConfigId) return apiKeyConfigId;
	const [, dbConfig] = await asaw(getDBConfigByUser(true));
	return (dbConfig as { id?: string } | undefined)?.id || null;
}
