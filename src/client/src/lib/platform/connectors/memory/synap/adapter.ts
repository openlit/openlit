/**
 * Synap by Maximem memory connector.
 *
 * Talks to the Synap runtime API (hosted `https://synap-cloud-prod.maximem.ai`
 * or a self-hosted deployment) with an instance API key sent as a bearer token.
 * That key is the same one the Synap SDKs use, so every route here is one the
 * SDK itself calls.
 *
 * Synap files a memory under a scope: a user, a customer, or the whole client.
 * The Memory page's user filter is the Synap `user_id`. Its agent filter is
 * relabelled "Customer" and sent as the Synap `customer_id`, because Synap has
 * no agent scope and a B2B instance refuses a write or a user-level read that
 * names no customer. A B2C instance takes `user_id` alone and rejects a
 * `customer_id`; the server's message reaches the operator unchanged.
 *
 * The runtime API has no route that lists memories, so `list` is unsupported
 * rather than faked out of an empty search. The listing route lives on the
 * management plane and needs a management-scoped key, which is not the key an
 * instance hands out. Search, by id read, text replacement and delete are all
 * runtime routes.
 *
 * Writes are asynchronous: `add` queues a document and Synap extracts memories
 * from it, so the record `add` returns is the queued ingestion, not a memory.
 * `delete` is a soft delete by default; the memory is hidden at once and stays
 * restorable until the instance's deletion period ends.
 */

import getMessage from "@/constants/messages";
import type { ConnectorHealthResult } from "../../types";
import { SourceResponseError } from "../../datasource/http/safe-fetch";
import type { ResolvedSecret } from "../../datasource/http/secret";
import { BaseMemoryAdapter } from "../base-adapter";
import { memoryHttpVendorFields, memoryPageFilters } from "../config-fields";
import { memoryBaseUrl, memoryRequest } from "../http";
import type {
	MemoryCapabilities,
	MemoryRecord,
	MemorySearchQuery,
	MemorySourceDescriptor,
	MemoryTypeDescriptor,
	MemoryUpdateInput,
	MemoryWriteInput,
} from "../types";
import {
	asRecord,
	requireObject,
	stringValue,
	writeContent,
} from "../values";

const DEFAULT_URL = "https://synap-cloud-prod.maximem.ai";
const DOCS_URL = "https://docs.maximem.ai";
const DEFAULT_SEARCH_LIMIT = 10;

/** Marks the record `add` returns: a queued ingestion, which has no memory id yet. */
const INGESTION_PREFIX = "ingestion:";

/** The by-type lists a fetch answers with when it is not asked for the ranked shape. */
const BY_TYPE_KEYS = [
	"facts",
	"preferences",
	"episodes",
	"emotions",
	"temporal_events",
	"passages",
	"records",
	"fetched",
];

const SYNAP_CAPABILITIES: MemoryCapabilities = {
	add: true,
	search: true,
	get: true,
	list: false,
	update: true,
	delete: true,
	feedback: false,
};

function numberValue(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isStatus(error: unknown, ...codes: number[]): boolean {
	return error instanceof SourceResponseError && codes.includes(error.status);
}

/** Search hits arrive best first in the ranked shape and grouped by type otherwise. */
function contextItems(raw: unknown): unknown[] {
	const context = asRecord(asRecord(raw).context);
	if (Array.isArray(context.items)) return context.items;
	const items: unknown[] = [];
	for (const key of BY_TYPE_KEYS) {
		const group = context[key];
		if (Array.isArray(group)) items.push(...group);
	}
	return items;
}

/**
 * A search hit. Synap's `confidence` is how sure extraction was, not how well
 * the hit matches the query, so it is not reported as a score. `rank_score` is
 * the one number Synap promises sorts a hit by relevance, and only a ranked
 * answer carries it.
 */
function normalizeHit(
	raw: unknown,
	scope: { userId?: string; customerId?: string }
): MemoryRecord | null {
	const row = asRecord(raw);
	const id = stringValue(row.id);
	const content = stringValue(row.content);
	if (!id || !content) return null;
	const metadata = asRecord(row.metadata);
	const category = stringValue(row.category);
	const sourceDocumentId = stringValue(row.source_document_id);
	const saidAt = stringValue(row.said_at);
	const eventDate = stringValue(row.event_date);
	return {
		id,
		content,
		userId: scope.userId,
		agentId: scope.customerId,
		metadata: {
			...metadata,
			...(stringValue(row.source) ? { source: row.source } : {}),
			...(sourceDocumentId ? { source_document_id: sourceDocumentId } : {}),
			...(saidAt ? { said_at: saidAt } : {}),
			...(eventDate ? { event_date: eventDate } : {}),
		},
		categories: category ? [category] : undefined,
		score: numberValue(metadata.rank_score),
	};
}

/** One memory read or rewritten by id. The row carries no user or customer. */
function normalizeMemory(raw: unknown): MemoryRecord | null {
	const row = asRecord(raw);
	const id = stringValue(row.memory_id);
	const content = stringValue(row.content);
	if (!id || !content) return null;
	const category = stringValue(row.category);
	const subcategory = stringValue(row.subcategory);
	const sourceDocumentId = stringValue(row.source_document_id);
	const memoryType = stringValue(row.memory_type);
	const confidence = numberValue(row.confidence);
	return {
		id,
		content,
		metadata: {
			// Caller-supplied metadata first, so Synap's own fields win on a clash.
			...asRecord(row.metadata),
			...(memoryType ? { memory_type: memoryType } : {}),
			...(confidence !== undefined ? { confidence } : {}),
			...(subcategory ? { subcategory } : {}),
			...(sourceDocumentId ? { source_document_id: sourceDocumentId } : {}),
		},
		categories: category ? [category] : undefined,
		createdAt: stringValue(row.created_at),
		updatedAt: stringValue(row.updated_at),
	};
}

export class SynapAdapter extends BaseMemoryAdapter {
	readonly type = "synap";

	private get baseUrl(): string {
		return memoryBaseUrl(this.descriptor, DEFAULT_URL);
	}

	private request<T>(
		path: string,
		opts: {
			method?: string;
			body?: unknown;
			timeoutMs?: number;
			retry?: boolean;
		} = {}
	) {
		return memoryRequest<T>(this.descriptor, this.baseUrl, path, {
			...opts,
			// The bearer key must not cross plain HTTP unless the operator opts in.
			httpsOnlyByDefault: true,
			authHeaders: (secret: ResolvedSecret): Record<string, string> => {
				const apiKey = secret.credentials.apiKey || secret.raw;
				return apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
			},
		});
	}

	capabilities(): MemoryCapabilities {
		return { ...SYNAP_CAPABILITIES };
	}

	async healthCheck(): Promise<ConnectorHealthResult> {
		const started = Date.now();
		try {
			// `whoami` is the route the SDKs call to turn a key into an instance. It
			// authenticates the key, reads nothing of the customer's and writes
			// nothing, so a wrong, revoked or expired key cannot pass it.
			const body = requireObject(
				await this.request("api/v1/auth/whoami", { timeoutMs: 10_000 }),
				getMessage().MEMORY_CONNECTOR_BAD_RESPONSE
			);
			if (!stringValue(body.instance_id)) {
				throw new Error(getMessage().MEMORY_CONNECTOR_BAD_RESPONSE);
			}
			return { ok: true, latencyMs: Date.now() - started };
		} catch (error) {
			return {
				ok: false,
				latencyMs: Date.now() - started,
				message: isStatus(error, 401)
					? getMessage().MEMORY_CONNECTOR_SYNAP_AUTH_FAILED
					: String((error as Error)?.message || error),
			};
		}
	}

	async add(input: MemoryWriteInput): Promise<MemoryRecord[]> {
		const messages = getMessage();
		const content = writeContent(input);
		if (!content) throw new Error(messages.MEMORY_CONNECTOR_CONTENT_REQUIRED);
		const userId = stringValue(input.userId);
		const customerId = stringValue(input.agentId);
		const metadata = asRecord(input.metadata);
		const result = requireObject(
			await this.request("api/v1/memories/create", {
				method: "POST",
				body: {
					document: content,
					...(userId ? { user_id: userId } : {}),
					...(customerId ? { customer_id: customerId } : {}),
					...(Object.keys(metadata).length ? { metadata } : {}),
				},
				// Without a document id a retry after a timeout queues the text twice.
				retry: false,
			}),
			messages.MEMORY_CONNECTOR_BAD_RESPONSE
		);
		const ingestionId = stringValue(result.ingestion_id);
		if (!ingestionId) throw new Error(messages.MEMORY_CONNECTOR_BAD_RESPONSE);
		const status = stringValue(result.status) || "queued";
		if (status === "failed") {
			throw new Error(
				stringValue(result.error_message) || messages.MEMORY_CONNECTOR_SYNAP_ADD_FAILED
			);
		}
		// What was stored is a document. Its memories are extracted afterwards, so
		// there is no memory id to hand back yet.
		return [
			{
				id: `${INGESTION_PREFIX}${ingestionId}`,
				content,
				userId,
				agentId: customerId,
				metadata: {
					...metadata,
					synap: {
						kind: "ingestion",
						ingestion_id: ingestionId,
						...(stringValue(result.document_id)
							? { document_id: result.document_id }
							: {}),
						status,
					},
				},
				createdAt: stringValue(result.queued_at),
			},
		];
	}

	async search(query: MemorySearchQuery): Promise<MemoryRecord[]> {
		const messages = getMessage();
		const q = query.query.trim();
		if (!q) throw new Error(messages.MEMORY_CONNECTOR_QUERY_REQUIRED);
		const userId = stringValue(query.userId);
		const customerId = stringValue(query.agentId);
		const limit = query.limit || DEFAULT_SEARCH_LIMIT;
		// Synap reads at the narrowest scope named: a user, else a customer, else
		// the whole client.
		const route = userId ? "user" : customerId ? "customer" : "client";
		const raw = await this.request(`v1/context/${route}/fetch`, {
			method: "POST",
			body: {
				search_query: [q],
				max_results: limit,
				response_shape: "ranked",
				...(userId ? { user_id: userId } : {}),
				...(customerId ? { customer_id: customerId } : {}),
			},
			// Synap charges for every search it processes, so a retry after a lost
			// response would bill the same search twice.
			retry: false,
		});
		requireObject(raw, messages.MEMORY_CONNECTOR_BAD_RESPONSE);
		return contextItems(raw)
			.map((item) => normalizeHit(item, { userId, customerId }))
			.filter((record): record is MemoryRecord => !!record)
			.slice(0, limit);
	}

	async get(id: string): Promise<MemoryRecord | null> {
		const memoryId = stringValue(id);
		// A queued ingestion has no memory behind it yet.
		if (!memoryId || memoryId.startsWith(INGESTION_PREFIX)) return null;
		let body: unknown;
		try {
			body = await this.request(`api/v1/memories/${encodeURIComponent(memoryId)}`);
		} catch (error) {
			// 404: gone or not this key's. 400: not a memory id, such as a passage
			// or record a search can also return.
			if (isStatus(error, 400, 404)) return null;
			throw error;
		}
		return normalizeMemory(
			requireObject(body, getMessage().MEMORY_CONNECTOR_BAD_RESPONSE)
		);
	}

	async update(id: string, input: MemoryUpdateInput): Promise<MemoryRecord> {
		const messages = getMessage();
		const memoryId = stringValue(id);
		const content = stringValue(input.content);
		if (!memoryId || memoryId.startsWith(INGESTION_PREFIX)) {
			throw new Error(messages.MEMORY_DETAIL_NOT_FOUND);
		}
		if (!content) throw new Error(messages.MEMORY_CONNECTOR_CONTENT_REQUIRED);
		let body: unknown;
		try {
			body = await this.request(`api/v1/memories/${encodeURIComponent(memoryId)}`, {
				method: "PATCH",
				// "replace" is the one strategy the server applies as named; the
				// default, "smart-merge", falls back to it. The route stores the text
				// and ignores metadata, so none is sent.
				body: { document: content, merge_strategy: "replace" },
				retry: false,
			});
		} catch (error) {
			if (isStatus(error, 400, 404)) throw new Error(messages.MEMORY_DETAIL_NOT_FOUND);
			throw error;
		}
		const record = normalizeMemory(
			requireObject(body, messages.MEMORY_CONNECTOR_BAD_RESPONSE)
		);
		if (!record) throw new Error(messages.MEMORY_CONNECTOR_BAD_RESPONSE);
		return record;
	}

	async delete(id: string): Promise<void> {
		const messages = getMessage();
		const memoryId = stringValue(id);
		if (!memoryId || memoryId.startsWith(INGESTION_PREFIX)) {
			throw new Error(messages.MEMORY_DETAIL_NOT_FOUND);
		}
		let body: unknown;
		try {
			body = await this.request(`api/v1/memories/${encodeURIComponent(memoryId)}`, {
				method: "DELETE",
				retry: false,
			});
		} catch (error) {
			if (isStatus(error, 400, 404)) throw new Error(messages.MEMORY_DETAIL_NOT_FOUND);
			throw error;
		}
		const result = requireObject(body, messages.MEMORY_CONNECTOR_BAD_RESPONSE);
		// HTTP 200 can still carry a store Synap could not clear.
		if (stringValue(result.status) === "partial") {
			const stores = Array.isArray(result.still_present_in)
				? result.still_present_in
						.map((store) => stringValue(store))
						.filter((store): store is string => !!store)
				: [];
			throw new Error(messages.MEMORY_CONNECTOR_SYNAP_DELETE_PARTIAL(stores.join(", ")));
		}
	}
}

export const synapAdapterFactory = {
	type: "synap",
	create: (descriptor: MemorySourceDescriptor) => new SynapAdapter(descriptor),
	describe: (): MemoryTypeDescriptor => {
		const messages = getMessage();
		return {
			type: "synap",
			displayName: "Synap by Maximem",
			description: messages.MEMORY_CONNECTOR_SYNAP_DESCRIPTION,
			capabilities: { ...SYNAP_CAPABILITIES },
			configFields: memoryHttpVendorFields({
				placeholder: DEFAULT_URL,
				allowHttpDefault: false,
			}),
			filterFields: memoryPageFilters([
				"userId",
				{ key: "agentId", label: messages.MEMORY_CONNECTOR_FIELD_SYNAP_CUSTOMER },
			]),
			authStyle: "api-key",
			authHelp: messages.MEMORY_CONNECTOR_AUTH_HELP_SYNAP,
			docsUrl: DOCS_URL,
		};
	},
};
