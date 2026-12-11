import { getCurrentUser } from "@/lib/session";
import { errorResponse } from "@/utils/api-response";
import asaw from "@/utils/asaw";
import {
	deleteTelemetrySource,
	updateTelemetrySource,
} from "@/lib/telemetry-source-crud";
import { NextRequest } from "next/server";
import { withConnectorAccess, withConnectorAudit } from "@/lib/access/connector-route";
import {
	deleteMemoryConnector,
	isMemoryConnectorId,
	updateMemoryConnector,
} from "@/lib/platform/connectors/memory/crud";
import {
	deleteScannerConnector,
	isScannerConnectorId,
	updateScannerConnector,
} from "@/lib/platform/connectors/scanner/crud";

function telemetrySourceId(id: string) {
	return id.startsWith("telemetry:") ? id.slice("telemetry:".length) : id;
}

async function PATCHHandler(
	request: NextRequest,
	{ params: paramsPromise }: { params: Promise<{ id: string }> }
) {
	const params = await paramsPromise;
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		return Response.json({ err: "Invalid JSON" }, { status: 400 });
	}
	if (isMemoryConnectorId(params.id)) {
		const [err, connector] = await asaw(updateMemoryConnector(params.id, body));
		if (err) return errorResponse(err, "Failed to update connector");
		return Response.json(connector);
	}
	if (isScannerConnectorId(params.id)) {
		const [err, connector] = await asaw(updateScannerConnector(params.id, body));
		if (err) return errorResponse(err, "Failed to update connector");
		return Response.json(connector);
	}
	const [err, connector] = await asaw(updateTelemetrySource(telemetrySourceId(params.id), body));
	if (err) return errorResponse(err, "Failed to update connector");
	return Response.json({ ...connector, category: "datasource", scope: "project" });
}

async function DELETEHandler(
	_request: NextRequest,
	{ params: paramsPromise }: { params: Promise<{ id: string }> }
) {
	const params = await paramsPromise;
	const user = await getCurrentUser();
	if (!user) return Response.json("Unauthorized", { status: 401 });
	if (isMemoryConnectorId(params.id)) {
		const [err, result] = await asaw(deleteMemoryConnector(params.id));
		if (err) return errorResponse(err, "Failed to delete connector");
		return Response.json(result);
	}
	if (isScannerConnectorId(params.id)) {
		const [err, result] = await asaw(deleteScannerConnector(params.id));
		if (err) return errorResponse(err, "Failed to delete connector");
		return Response.json(result);
	}
	const [err, result] = await asaw(deleteTelemetrySource(telemetrySourceId(params.id)));
	if (err) return errorResponse(err, "Failed to delete connector");
	return Response.json(result);
}

export const PATCH = withConnectorAudit(withConnectorAccess("update", PATCHHandler));
export const DELETE = withConnectorAudit(withConnectorAccess("delete", DELETEHandler));
