/**
 * Serialized read-modify-write of scanner connector metadata.
 *
 * Scan jobs and other scanner runs live in `ConnectorInstance.metadata`. Updates
 * for one connector are chained in this process, and each write only lands if
 * the stored metadata is still the value it read, so a write from another
 * server process is retried on top of the newer value instead of erased.
 */

import { SCANNER_METADATA_CONFLICT } from "@/constants/messages/en";
import prisma from "@/lib/prisma";

const METADATA_WRITE_ATTEMPTS = 5;

const queues = new Map<string, Promise<unknown>>();

export function parseJsonObject(raw: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(raw || "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		/* keep empty */
	}
	return {};
}

async function writeScannerMetadata(
	instanceId: string,
	update: (metadata: Record<string, unknown>) => Record<string, unknown>
): Promise<Record<string, unknown> | null> {
	for (let attempt = 0; attempt < METADATA_WRITE_ATTEMPTS; attempt += 1) {
		const existing = await prisma.connectorInstance.findFirst({
			where: { id: instanceId },
			select: { metadata: true },
		});
		if (!existing) return null;
		const metadata = update(parseJsonObject(existing.metadata || "{}"));
		const { count } = await prisma.connectorInstance.updateMany({
			where: { id: instanceId, metadata: existing.metadata },
			data: { metadata: JSON.stringify(metadata) },
		});
		if (count) return metadata;
		// Back off a little, with jitter, so competing writers stop colliding.
		if (attempt < METADATA_WRITE_ATTEMPTS - 1) {
			await new Promise((resolve) => setTimeout(resolve, (10 + Math.random() * 40) * (attempt + 1)));
		}
	}
	throw new Error(SCANNER_METADATA_CONFLICT);
}

export async function updateScannerMetadata(
	instanceId: string,
	update: (metadata: Record<string, unknown>) => Record<string, unknown>
): Promise<Record<string, unknown> | null> {
	const previous = queues.get(instanceId) || Promise.resolve();
	const next = previous
		.catch(() => undefined)
		.then(() => writeScannerMetadata(instanceId, update));
	queues.set(instanceId, next);
	try {
		return await next;
	} finally {
		if (queues.get(instanceId) === next) queues.delete(instanceId);
	}
}
