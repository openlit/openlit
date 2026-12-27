import { generateText } from "ai";
import { createModel } from "@/lib/platform/providers/create-model";
import { samplingFor } from "@/lib/platform/providers/sampling";

export interface ProviderConfig {
	provider: string;
	model: string;
	apiKey: string;
	baseUrl?: string;
	temperature?: number;
	maxTokens?: number;
	topP?: number;
	systemPrompt?: string;
}

export interface GenerationResult {
	text: string;
	usage: {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
		cacheReadTokens?: number;
		cacheCreationTokens?: number;
	};
	finishReason: string;
	model: string;
}

export class AISdkAdapter {
	/**
	 * Generate text completion using the specified provider and model
	 */
	static async generateCompletion(
		config: ProviderConfig
	): Promise<GenerationResult> {
		// Validate provider name to prevent prototype pollution
		if (!config.provider || typeof config.provider !== 'string') {
			throw new Error('Invalid provider name');
		}

		// Validate model name to prevent injection attacks
		if (!config.model || typeof config.model !== 'string') {
			throw new Error('Invalid model name');
		}

		const modelInstance = createModel(
			config.provider,
			config.apiKey,
			config.model,
			config.baseUrl
		);

		// Build typed AI SDK v6 options (maxOutputTokens replaced v4 maxTokens)
		const options: Parameters<typeof generateText>[0] = {
			model: modelInstance,
			prompt: config.systemPrompt || "",
			...samplingFor(modelInstance, {
				temperature: config.temperature,
				topP: config.topP,
			}),
			...(config.maxTokens !== undefined
				? { maxOutputTokens: config.maxTokens }
				: {}),
		};

		const result = await generateText(options);

		// Vercel AI SDK uses inputTokens/outputTokens (not promptTokens/completionTokens)
		const promptTokens = result.usage?.inputTokens ?? (result.usage as any)?.promptTokens ?? 0;
		const completionTokens = result.usage?.outputTokens ?? (result.usage as any)?.completionTokens ?? 0;
		const cacheReadTokens =
			(result.usage as any)?.inputTokenDetails?.cacheReadTokens ??
			result.usage?.cachedInputTokens ??
			0;
		const cacheCreationTokens =
			(result.usage as any)?.inputTokenDetails?.cacheWriteTokens ?? 0;

		return {
			text: result.text,
			usage: {
				promptTokens,
				completionTokens,
				totalTokens: promptTokens + completionTokens,
				...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
				...(cacheCreationTokens > 0 ? { cacheCreationTokens } : {}),
			},
			finishReason: result.finishReason,
			model: `${config.provider}/${config.model}`,
		};
	}
}
