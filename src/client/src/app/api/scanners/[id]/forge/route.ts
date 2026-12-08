import { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/session";
import { errorResponse } from "@/utils/api-response";
import { withScannerAccess, withScannerAudit } from "@/lib/access/scanner-route";
import { runScannerForge } from "@/lib/platform/connectors/scanner/forge-crud";
import { parseScannerForgeInput } from "@/lib/platform/connectors/scanner/forge-params";
import { ScannerForgeRunError } from "@/lib/platform/connectors/scanner/forge-runs";
import { sanitizeErrorMessage } from "@/utils/validation";
import type { ScannerForgeRunInput } from "@/lib/platform/connectors/scanner/types";
import { SCANNER_FORGE_FAILED, SCANNER_INVALID_JSON } from "@/constants/messages/en";

export const maxDuration = 120;

async function POSTHandler(
	request: NextRequest,
	{ params }: { params: { id: string } }
) {
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	let body: Record<string, unknown> = {};
	try {
		const text = await request.text();
		if (text.trim()) {
			const parsed: unknown = JSON.parse(text);
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				return Response.json({ err: SCANNER_INVALID_JSON }, { status: 400 });
			}
			body = parsed as Record<string, unknown>;
		}
	} catch {
		return Response.json({ err: SCANNER_INVALID_JSON }, { status: 400 });
	}
	let input: ScannerForgeRunInput;
	try {
		input = parseScannerForgeInput(body);
	} catch (error) {
		return Response.json(
			{ err: error instanceof Error ? error.message : SCANNER_FORGE_FAILED },
			{ status: 400 }
		);
	}
	// Not asaw: it stringifies errors, and a failed run carries the run it recorded.
	try {
		return Response.json(await runScannerForge(params.id, input));
	} catch (err) {
		if (err instanceof ScannerForgeRunError) {
			return Response.json(
				{ err: sanitizeErrorMessage(err, SCANNER_FORGE_FAILED), run: err.run },
				{ status: 400 }
			);
		}
		return errorResponse(err, SCANNER_FORGE_FAILED);
	}
}

export const POST = withScannerAudit(withScannerAccess("scan", POSTHandler));
