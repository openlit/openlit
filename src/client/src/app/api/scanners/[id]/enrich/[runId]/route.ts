import { getCurrentUser } from "@/lib/session";
import { errorResponse } from "@/utils/api-response";
import asaw from "@/utils/asaw";
import { withScannerAccess, withScannerAudit } from "@/lib/access/scanner-route";
import {
	discardScannerEnrich,
	getScannerEnrichRun,
} from "@/lib/platform/connectors/scanner/enrich-crud";
import { isScannerEnrichRunId, isScannerEnrichRunNotFound } from "@/lib/platform/connectors/scanner/enrich-params";
import {
	SCANNER_ENRICH_FAILED,
	SCANNER_ENRICH_RUN_ID_INVALID,
	SCANNER_ENRICH_RUN_NOT_FOUND,
	SCANNER_UNAUTHORIZED,
} from "@/constants/messages/en";

type RouteContext = { params: { id: string; runId: string } };

async function GETHandler(_request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json(SCANNER_UNAUTHORIZED, { status: 401 });
	if (!isScannerEnrichRunId(params.runId)) {
		return Response.json({ err: SCANNER_ENRICH_RUN_ID_INVALID }, { status: 400 });
	}
	const [err, run] = await asaw(getScannerEnrichRun(params.id, params.runId));
	if (isScannerEnrichRunNotFound(err)) return Response.json({ err: SCANNER_ENRICH_RUN_NOT_FOUND }, { status: 404 });
	if (err) return errorResponse(err, SCANNER_ENRICH_FAILED);
	return Response.json({ run });
}

async function DELETEHandler(_request: Request, { params }: RouteContext) {
	const user = await getCurrentUser();
	if (!user) return Response.json(SCANNER_UNAUTHORIZED, { status: 401 });
	if (!isScannerEnrichRunId(params.runId)) {
		return Response.json({ err: SCANNER_ENRICH_RUN_ID_INVALID }, { status: 400 });
	}
	const [err, result] = await asaw(discardScannerEnrich(params.id, params.runId));
	if (isScannerEnrichRunNotFound(err)) return Response.json({ err: SCANNER_ENRICH_RUN_NOT_FOUND }, { status: 404 });
	if (err) return errorResponse(err, SCANNER_ENRICH_FAILED);
	return Response.json(result);
}

export const GET = withScannerAccess("read", GETHandler);
export const DELETE = withScannerAudit(withScannerAccess("scan", DELETEHandler));
