import getMessage from "@/constants/messages";
import { getModelCostCalculator } from "@/lib/platform/pricing/model-cost";
import { streamText, generateText, stepCountIs } from "ai";
import { getChatSystemPrompt } from "./schema-context";
import { validateSQL, extractSQLFromResponse } from "./sql-validator";
import { intelligenceDataCollector } from "../common";
import { isNativeSqlChatAvailable } from "@/lib/telemetry-source";
import {
	addMessage,
	getConversationMessages,
	updateConversation,
} from "./conversation";
import { getChatTools } from "./tools";
import { authorizeTelemetrySQLRouting } from "./telemetry-sql-routing";
import { createModel } from "@/lib/platform/providers/create-model";

export { CHAT_PROVIDER_IDS, isChatProvider } from "@/constants/chat-providers";
// Kept for callers outside this repository that still import it from here.
export { createModel as getModelInstance } from "@/lib/platform/providers/create-model";

// ==================== Error Formatting ====================

const AUTH_ERROR_CODES = new Set([
	"invalid_api_key",
	"api_key_required",
	"api_key_expired",
	"api_key_disabled",
	"authentication_error",
]);

const BILLING_ERROR_CODES = new Set([
	"insufficient_balance",
	"billing_payment_pending",
	"insufficient_quota",
]);

function redactSecretsInMessage(raw: string): string {
	return raw
		.replace(
			/\b(?:Bearer\s+|(?:sk|xd|rk|pk|key|tok|api[_-]?key)[-_:=]\s*)[A-Za-z0-9._\-:=+/]{6,}/gi,
			"***"
		)
		.replace(/[a-zA-Z0-9_\-:=+/]{30,}/g, "***");
}

function readNumericStatus(obj: any): number | undefined {
	if (!obj || typeof obj !== "object") return undefined;
	const candidates = [
		obj.statusCode,
		obj.status,
		obj.error?.statusCode,
		obj.error?.status,
		obj.data?.error?.statusCode,
		obj.data?.error?.status,
		obj.data?.statusCode,
		obj.data?.status,
	];
	for (const candidate of candidates) {
		if (typeof candidate === "number" && Number.isFinite(candidate)) {
			return candidate;
		}
	}
	return undefined;
}

function unwrapStreamError(err: any): {
	statusCode?: number;
	errorCode?: string;
	message?: string;
} {
	let statusCode: number | undefined;
	let errorCode: string | undefined;
	const topLevelMessage =
		typeof err?.message === "string" &&
		err.message &&
		err.name !== "AI_RetryError" &&
		!err.lastError &&
		!err.cause
			? err.message
			: undefined;
	let cursor = err;

	for (let depth = 0; cursor && typeof cursor === "object" && depth < 5; depth++) {
		if (statusCode === undefined) {
			statusCode = readNumericStatus(cursor);
		}
		if (!errorCode) {
			const rawCode =
				cursor.data?.error?.code ??
				cursor.data?.code ??
				cursor.error?.code ??
				(typeof cursor.code === "string" ? cursor.code : undefined);
			if (typeof rawCode === "string" && rawCode.trim()) {
				errorCode = rawCode.trim().toLowerCase();
			}
		}
		cursor = cursor.lastError ?? cursor.cause;
	}

	return { statusCode, errorCode, message: topLevelMessage };
}

export function formatStreamError(e: any): string {
	const { statusCode, errorCode, message } = unwrapStreamError(e);

	if (statusCode === 401 || (errorCode && AUTH_ERROR_CODES.has(errorCode))) {
		return "Invalid API key. Please check your API key in Chat Settings and Vault.";
	} else if (
		statusCode === 402 ||
		(errorCode && BILLING_ERROR_CODES.has(errorCode))
	) {
		return getMessage().CHAT_STREAM_BILLING_LIMIT_REACHED;
	} else if (statusCode === 429) {
		return "Rate limit exceeded. Please wait a moment and try again.";
	} else if (statusCode === 403) {
		return "Access denied. Your API key may not have permission for this model.";
	} else if (statusCode === 404 || errorCode === "model_not_found") {
		return "Model not found. Please check the model name in Chat Settings.";
	} else if (typeof statusCode === "number" && statusCode >= 500) {
		return "The AI provider is experiencing issues. Please try again later.";
	} else if (message) {
		return redactSecretsInMessage(message);
	}
	return "An error occurred while generating the response.";
}

// ==================== Build Messages ====================

export async function buildConversationMessages(
	conversationId: string,
	content: string
): Promise<{ role: "user" | "assistant"; content: string }[]> {
	const { data: history } = await getConversationMessages(conversationId, 20);
	const messages: { role: "user" | "assistant"; content: string }[] = [];

	if (history && history.length > 0) {
		for (const msg of history) {
			if (msg.role === "user" || msg.role === "assistant") {
				messages.push({ role: msg.role, content: msg.content });
			}
		}
	}

	if (messages.length === 0 || messages[messages.length - 1].content !== content) {
		messages.push({ role: "user", content });
	}

	return messages;
}

// ==================== Stream Chat ====================

export interface StreamChatParams {
	conversationId: string;
	content: string;
	provider: string;
	apiKey: string;
	model: string;
	baseUrl?: string;
	userId: string;
	dbConfigId: string;
	environment?: string;
	onDelta?: (text: string) => void;
	onStep?: (label: string, status?: "active" | "complete" | "error", detail?: string) => void;
}

export interface StreamChatResult {
	responseText: string;
	streamError: any;
}

/**
 * Execute a streaming chat request. Returns the full response text and any stream error.
 * Also handles:
 * - Saving assistant message with token/cost stats
 * - Executing SQL blocks and appending results
 * - Generating conversation title for first message
 * - Handling tool call fallback text
 */
export async function streamChatMessage(params: StreamChatParams): Promise<StreamChatResult> {
	const { conversationId, content, provider, apiKey, model, baseUrl, userId, dbConfigId, environment, onDelta, onStep } = params;

	// Save user message
	onStep?.("Saving user message", "active");
	await addMessage({ conversationId, role: "user", content });
	onStep?.("Saving user message", "complete");

	// Build messages
	onStep?.("Loading conversation context", "active");
	const messages = await buildConversationMessages(conversationId, content);
	onStep?.("Loading conversation context", "complete", `${messages.length} messages loaded`);

	// Create model instance
	onStep?.("Preparing model and tools", "active", `${provider} / ${model}`);
	const modelInstance = createModel(provider, apiKey, model, baseUrl);
	const costOf = await getModelCostCalculator(provider, model, dbConfigId);

	const isFirstMessage = messages.filter((m) => m.role === "user").length === 1;
	const tools = getChatTools(userId, dbConfigId, environment);
	onStep?.("Preparing model and tools", "complete", `${Object.keys(tools).length} tools available`);

	let streamError: any = null;
	let finishText = "";

	// Shared usage stats — written by onFinish, read after stream consumption
	let finishStats = { promptTokens: 0, completionTokens: 0, cost: 0 };
	let finishResolve: () => void;
	const finishPromise = new Promise<void>((resolve) => { finishResolve = resolve; });

	const result = streamText({
		model: modelInstance,
		system: getChatSystemPrompt(),
		messages,
		tools,
		stopWhen: stepCountIs(6),
		onError: ({ error }) => {
			streamError = error;
		},
		onFinish: async ({ text, usage, steps }) => {
			const promptTokens = usage?.inputTokens ?? 0;
			const completionTokens = usage?.outputTokens ?? 0;
			const cacheReadTokens =
				(usage as any)?.inputTokenDetails?.cacheReadTokens ??
				usage?.cachedInputTokens ??
				0;
			const cacheCreationTokens =
				(usage as any)?.inputTokenDetails?.cacheWriteTokens ?? 0;
			const cost = costOf({
				promptTokens,
				completionTokens,
				cacheReadTokens,
				cacheCreationTokens,
			});

			// Store stats so the main flow can use them when saving the message
			finishStats = { promptTokens, completionTokens, cost };

			// Build tool-call fallback text if no LLM text was produced
			let finalText = text;
			if (!finalText && steps) {
				const summaries: string[] = [];
				for (const step of steps) {
					if (step.toolResults) {
						for (const tr of step.toolResults as any[]) {
							const r = tr.result;
							if (r?.success) {
								let msg = `**${r.message}**`;
								if (r.details) msg += `\n\n${r.details}`;
								summaries.push(msg);
							} else if (r?.error) {
								summaries.push(`**Error:** ${r.error}`);
							}
						}
					}
				}
				if (summaries.length > 0) finalText = summaries.join("\n\n");
			}
			finishText = finalText || "";

			// Update conversation stats
			await updateConversation(conversationId, {
				addPromptTokens: promptTokens,
				addCompletionTokens: completionTokens,
				addCost: cost,
				incrementMessages: true,
			});

			// Generate title for first message
			if (isFirstMessage && finalText) {
				generateConversationTitle(provider, apiKey, model, baseUrl, content, finalText, conversationId).catch(() => {
					updateConversation(conversationId, {
						title: content.slice(0, 50) + (content.length > 50 ? "..." : ""),
					}).catch(() => {});
				});
			}

			finishResolve!();
		},
	});

	// Consume the stream
	onStep?.("Generating response", "active");
	const fullStream = result.fullStream;
	const parts: string[] = [];
	let hasText = false;
	const toolResultMessages: string[] = [];

	for await (const part of fullStream) {
		const textDelta =
			part.type === "text-delta"
				? ((part as any).text ?? (part as any).delta ?? "")
				: "";
		if (textDelta) {
			hasText = true;
			parts.push(textDelta);
			onDelta?.(textDelta);
		} else if (part.type === "tool-call" || part.type === "tool-input-start") {
			onStep?.(`Using ${(part as any).toolName || "tool"}`, "active");
		} else if (part.type === "tool-result") {
			const r = (part as any).result;
			onStep?.(`Using ${(part as any).toolName || "tool"}`, r?.success === false ? "error" : "complete");
			if (r?.success) {
				let msg = `**${r.message}**`;
				if (r.details) msg += `\n\n${r.details}`;
				toolResultMessages.push(msg);
			} else if (r?.error) {
				toolResultMessages.push(`**Error:** ${r.error}`);
			}
		}
	}

	if (!hasText && toolResultMessages.length > 0) {
		const fallbackText = toolResultMessages.join("\n\n");
		parts.push(fallbackText);
		onDelta?.(fallbackText);
	}

	if (!hasText && parts.length === 0 && !streamError) {
		await Promise.race([finishPromise, new Promise((r) => setTimeout(r, 5000))]);
		if (finishText) {
			parts.push(finishText);
			onDelta?.(finishText);
		}
	}

	let responseText = parts.join("");
	onStep?.("Generating response", "complete");

	// Handle API errors
	if (!responseText && streamError) {
		const errorMsg = formatStreamError(streamError);
		responseText = `**Error:** ${errorMsg}`;
		onDelta?.(responseText);
		await addMessage({ conversationId, role: "assistant", content: responseText, provider, model });
	}

	// Execute SQL blocks in the response and append results BEFORE returning to client
	if (responseText && !responseText.startsWith("**Error:**")) {
		onStep?.("Executing generated SQL", "active");
		const streamedText = responseText;
		responseText = await executeSQLBlocksInResponse(responseText, environment);
		onStep?.("Executing generated SQL", "complete");
		if (responseText.startsWith(streamedText) && responseText.length > streamedText.length) {
			onDelta?.(responseText.slice(streamedText.length));
		}

		// Wait for onFinish to complete so we have token/cost stats
		await Promise.race([finishPromise, new Promise((r) => setTimeout(r, 5000))]);

		onStep?.("Saving assistant response", "active");
		// Save the enriched message with query results AND token/cost stats
		await addMessage({
			conversationId,
			role: "assistant",
			content: responseText,
			promptTokens: finishStats.promptTokens,
			completionTokens: finishStats.completionTokens,
			cost: finishStats.cost,
			provider,
			model,
		});
		onStep?.("Saving assistant response", "complete");
	}

	return { responseText, streamError };
}

/**
 * Find SQL code blocks in a response, execute them, and append query-result blocks.
 */
async function executeSQLBlocksInResponse(text: string, environment?: string): Promise<string> {
	const sqlBlocks = extractSQLFromResponse(text);
	if (sqlBlocks.length === 0) return text;

	const chatSource = await isNativeSqlChatAvailable({
		signal: "intelligence",
		environment,
	});
	if (!chatSource.available || !chatSource.databaseConfigId) return text;

	let enrichedText = text;
	for (const sql of sqlBlocks) {
		const validation = validateSQL(sql);
		if (validation.valid && validation.query) {
			try {
				const routing = await authorizeTelemetrySQLRouting(validation.query, {
					environment,
					databaseConfigId: chatSource.databaseConfigId,
				});
				if (!routing.allowed) {
					enrichedText += `\n\n> ${routing.error}`;
					continue;
				}
				const { data: queryData, err: queryErr } = await intelligenceDataCollector({
					query: validation.query,
					enable_readonly: true,
				}, "query", chatSource.databaseConfigId);
				if (!queryErr && queryData) {
					const resultJson = JSON.stringify(queryData);
					const escapedSql = sql.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
					const sqlBlockRegex = new RegExp(
						"```sql\\s*\\n" + escapedSql.replace(/\n/g, "\\n") + "\\s*\\n?```"
					);
					if (sqlBlockRegex.test(enrichedText)) {
						enrichedText = enrichedText.replace(
							sqlBlockRegex,
							(match) => `${match}\n\`\`\`query-result\n${resultJson}\n\`\`\``
						);
					} else {
						enrichedText += `\n\n\`\`\`query-result\n${resultJson}\n\`\`\``;
					}
				}
			} catch {
				// Skip failed queries — user can run manually
			}
		}
	}
	return enrichedText;
}

// ==================== Title Generation ====================

async function generateConversationTitle(
	providerId: string,
	apiKey: string,
	modelName: string,
	baseUrl: string | undefined,
	userMessage: string,
	assistantResponse: string,
	conversationId: string
) {
	const modelInstance = createModel(providerId, apiKey, modelName, baseUrl);
	const { text: title } = await generateText({
		model: modelInstance,
		prompt: `Generate a short title (max 6 words) summarizing this conversation. User asked: "${userMessage.slice(0, 200)}" Assistant responded about: "${assistantResponse.slice(0, 200)}". Return ONLY the title text, no quotes or punctuation.`,
		maxOutputTokens: 20,
	});
	const cleanTitle = title.trim().replace(/^["']|["']$/g, "");
	if (cleanTitle) {
		await updateConversation(conversationId, { title: cleanTitle });
	}
}
