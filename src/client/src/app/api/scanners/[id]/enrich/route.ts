import { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/session";
import { errorResponse } from "@/utils/api-response";
import asaw from "@/utils/asaw";
import { withScannerAccess, withScannerAudit } from "@/lib/access/scanner-route";
import {
	latestScannerEnrichRun,
	startScannerEnrich,
} from "@/lib/platform/connectors/scanner/enrich-crud";
import {
	isScannerEnrichAlertNumber,
	parseScannerEnrichInput,
} from "@/lib/platform/connectors/scanner/enrich-params";
import { readBodyWithLimit } from "@/lib/platform/connectors/scanner/archive";
import { isScannerJobId } from "@/lib/platform/connectors/scanner/job-findings";
import {
	SCANNER_ENRICH_BODY_INVALID,
	SCANNER_ENRICH_BODY_TOO_LARGE,
	SCANNER_ENRICH_FAILED,
	SCANNER_ENRICH_FINDING_INVALID,
	SCANNER_INVALID_JSON,
	SCANNER_JOB_ID_INVALID,
	SCANNER_UNAUTHORIZED,
} from "@/constants/messages/en";

/** Largest Enrich start body: the real payload is a few hundred bytes. */
const MAX_BODY_BYTES = 16 * 1024;

class BodyTooLargeError extends Error {}

/**
 * Reads the request body without buffering more than the cap: a declared
 * Content-Length over it is refused before any byte is read, and a chunked or
 * understated body stops streaming once it passes the cap.
 */
async function readCappedBody(request: NextRequest): Promise<string> {
	if (!request.body) return "";
	const chunks: Buffer[] = [];
	await readBodyWithLimit(
		request,
		{ maxBytes: MAX_BODY_BYTES, tooLarge: () => new BodyTooLargeError() },
		(chunk) => {
			chunks.push(Buffer.from(chunk));
		}
	);
	return Buffer.concat(chunks).toString("utf8");
}

async function GETHandler(request: Request, { params }: { params: { id: string } }) {
	const user = await getCurrentUser();
	if (!user) return Response.json(SCANNER_UNAUTHORIZED, { status: 401 });
	const { searchParams } = new URL(request.url);
	const jobId = searchParams.get("jobId") || "";
	if (!isScannerJobId(jobId)) {
		return Response.json({ err: SCANNER_JOB_ID_INVALID }, { status: 400 });
	}
	const alertNumber = Number(searchParams.get("alertNumber"));
	if (!isScannerEnrichAlertNumber(alertNumber)) {
		return Response.json({ err: SCANNER_ENRICH_FINDING_INVALID }, { status: 400 });
	}
	const [err, run] = await asaw(latestScannerEnrichRun(params.id, jobId, alertNumber));
	if (err) return errorResponse(err, SCANNER_ENRICH_FAILED);
	return Response.json({ run });
}

async function POSTHandler(request: NextRequest, { params }: { params: { id: string } }) {
	const user = await getCurrentUser();
	if (!user) return Response.json(SCANNER_UNAUTHORIZED, { status: 401 });
	let body: Record<string, unknown> = {};
	let text: string;
	try {
		text = await readCappedBody(request);
	} catch (error) {
		if (error instanceof BodyTooLargeError) {
			return Response.json({ err: SCANNER_ENRICH_BODY_TOO_LARGE }, { status: 413 });
		}
		return Response.json({ err: SCANNER_INVALID_JSON }, { status: 400 });
	}
	if (text.trim()) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return Response.json({ err: SCANNER_INVALID_JSON }, { status: 400 });
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return Response.json({ err: SCANNER_ENRICH_BODY_INVALID }, { status: 400 });
		}
		body = parsed as Record<string, unknown>;
	}
	const [err, run] = await asaw(
		(async () => startScannerEnrich(params.id, parseScannerEnrichInput(body)))()
	);
	if (err) return errorResponse(err, SCANNER_ENRICH_FAILED);
	return Response.json({ run });
}

export const GET = withScannerAccess("read", GETHandler);
export const POST = withScannerAudit(withScannerAccess("scan", POSTHandler));
