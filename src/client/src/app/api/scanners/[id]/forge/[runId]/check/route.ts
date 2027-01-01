import { getCurrentUser } from "@/lib/session";
import {
	forgeErrorResponse,
	forgeJsonError,
	forgeUnauthorized,
} from "@/lib/platform/connectors/scanner/forge-response";
import asaw from "@/utils/asaw";
import { withScannerAccess } from "@/lib/access/scanner-route";
import { checkScannerForgeRun } from "@/lib/platform/connectors/scanner/forge-crud";
import { isScannerForgeRunId } from "@/lib/platform/connectors/scanner/forge-runs";
import { SCANNER_FORGE_CHECK_FAILED, SCANNER_FORGE_RUN_ID_INVALID } from "@/constants/messages/en";

export const maxDuration = 60;

async function GETHandler(
	_request: Request,
	{ params }: { params: { id: string; runId: string } }
) {
	const user = await getCurrentUser();
	if (!user) return forgeUnauthorized();
	if (!isScannerForgeRunId(params.runId)) {
		return forgeJsonError(SCANNER_FORGE_RUN_ID_INVALID, 400);
	}
	const [err, check] = await asaw(checkScannerForgeRun(params.id, params.runId));
	if (err) return forgeErrorResponse(err, SCANNER_FORGE_CHECK_FAILED);
	return Response.json({ check });
}

export const GET = withScannerAccess("read", GETHandler);
