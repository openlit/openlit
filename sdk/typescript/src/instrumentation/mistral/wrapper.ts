import { Span, SpanKind, Tracer, context, trace, Attributes } from '@opentelemetry/api';
import OpenlitConfig from '../../config';
import OpenLitHelper, {
  isFrameworkLlmActive,
  getFrameworkParentContext,
  getCurrentAgentVersion,
} from '../../helpers';
import SemanticConvention from '../../semantic-convention';
import BaseWrapper, { BaseSpanAttributes } from '../base-wrapper';

function spanCreationAttrs(
  operationName: string,
  requestModel: string
): Attributes {
  return {
    [SemanticConvention.GEN_AI_OPERATION]: operationName,
    [SemanticConvention.GEN_AI_PROVIDER_NAME_OTEL]: MistralWrapper.aiSystem,
    [SemanticConvention.GEN_AI_REQUEST_MODEL]: requestModel,
    [SemanticConvention.SERVER_ADDRESS]: MistralWrapper.serverAddress,
    [SemanticConvention.SERVER_PORT]: MistralWrapper.serverPort,
  };
}

class MistralWrapper extends BaseWrapper {
  static aiSystem = SemanticConvention.GEN_AI_SYSTEM_MISTRAL;
  static serverAddress = 'api.mistral.ai';
  static serverPort = 443;

  /**
   * Stamp `openlit.agent.version_hash` (auto) and `gen_ai.agent.version`
   * (user override, if set) on the span and return the same attributes so
   * the caller can merge them into the inference event extras.
   */
  static _stampAgentVersion(
    span: Span,
    args: {
      systemInstructionsJson?: string;
      toolDefinitionsJson?: string;
      primaryModel?: string;
      temperature?: number | null;
      top_p?: number | null;
      max_tokens?: number | null;
    }
  ): Record<string, string> {
    const out: Record<string, string> = {};
    try {
      const versionHash = OpenLitHelper.computeAgentVersionHash({
        systemInstructions: args.systemInstructionsJson ?? null,
        toolDefinitions: args.toolDefinitionsJson ?? null,
        primaryModel: args.primaryModel ?? null,
        runtimeConfig: {
          temperature: args.temperature ?? null,
          top_p: args.top_p ?? null,
          max_tokens: args.max_tokens ?? null,
          provider: SemanticConvention.GEN_AI_SYSTEM_MISTRAL,
        },
        providers: [SemanticConvention.GEN_AI_SYSTEM_MISTRAL],
      });
      if (versionHash) {
        out[SemanticConvention.OPENLIT_AGENT_VERSION_HASH] = versionHash;
        span.setAttribute(
          SemanticConvention.OPENLIT_AGENT_VERSION_HASH,
          versionHash
        );
      }
    } catch {
      // Hash computation must never fail the wrapped call.
    }
    const versionLabel = getCurrentAgentVersion();
    if (versionLabel) {
      out[SemanticConvention.GEN_AI_AGENT_VERSION] = versionLabel;
      span.setAttribute(SemanticConvention.GEN_AI_AGENT_VERSION, versionLabel);
    }
    return out;
  }

  static _patchChatCompletionCreate(tracer: Tracer): any {
    const genAIEndpoint = 'mistral.chat.completions';
    return (originalMethod: (...args: any[]) => any) => {
      return async function (this: any, ...args: any[]) {
        if (isFrameworkLlmActive()) return originalMethod.apply(this, args);
        const requestModel = args[0]?.model || 'mistral-small-latest';
        const requestSnapshot = { ...args[0] };
        const spanName = `${SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} ${requestModel}`;
        const effectiveCtx = getFrameworkParentContext() ?? context.active();
        const span = tracer.startSpan(spanName, {
          kind: SpanKind.CLIENT,
          attributes: spanCreationAttrs(SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, requestModel),
        }, effectiveCtx);
        return context
          .with(trace.setSpan(effectiveCtx, span), async () => {
            return originalMethod.apply(this, args);
          })
          .then((response: any) => {
            const isStream = requestSnapshot.stream === true || typeof response[Symbol.asyncIterator] === 'function';

            if (isStream) {
              return OpenLitHelper.createStreamProxy(
                response,
                MistralWrapper._chatCompletionGenerator({
                  args: [requestSnapshot],
                  genAIEndpoint,
                  response,
                  span,
                })
              );
            }

            return MistralWrapper._chatCompletion({ args: [requestSnapshot], genAIEndpoint, response, span });
          })
          .catch((e: any) => {
            OpenLitHelper.handleException(span, e);
            BaseWrapper.recordMetrics(span, {
              genAIEndpoint,
              model: requestModel,
              aiSystem: MistralWrapper.aiSystem,
              serverAddress: MistralWrapper.serverAddress,
              serverPort: MistralWrapper.serverPort,
              errorType: e?.constructor?.name || '_OTHER',
            });
            span.end();
            throw e;
          });
      };
    };
  }

  static async _chatCompletion({
    args,
    genAIEndpoint,
    response,
    span,
  }: {
    args: any[];
    genAIEndpoint: string;
    response: any;
    span: Span;
  }): Promise<any> {
    let metricParams;
    try {
      metricParams = await MistralWrapper._chatCompletionCommonSetter({
        args,
        genAIEndpoint,
        result: response,
        span,
      });
      return response;
    } catch (e: any) {
      OpenLitHelper.handleException(span, e);
      throw e;
    } finally {
      span.end();
      if (metricParams) {
        BaseWrapper.recordMetrics(span, metricParams);
      }
    }
  }

  static async *_chatCompletionGenerator({
    args,
    genAIEndpoint,
    response,
    span,
  }: {
    args: any[];
    genAIEndpoint: string;
    response: any;
    span: Span;
  }): AsyncGenerator<unknown, any, unknown> {
    let metricParams;
    const timestamps: number[] = [];
    const startTime = Date.now();
    const { messages } = args[0];
    let { tools } = args[0];
    const result = {
      id: '0',
      created: -1,
      model: '',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '' },
        },
      ],
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      },
    };

    const toolCalls: any[] = [];
    let reportedUsage: any;

    const finalize = async () => {
      if (toolCalls.length > 0) {
        result.choices[0].message = {
          ...result.choices[0].message,
          tool_calls: toolCalls
        } as any;
      }

      const reportedPrompt = reportedUsage?.promptTokens ?? reportedUsage?.prompt_tokens;
      const reportedCompletion = reportedUsage?.completionTokens ?? reportedUsage?.completion_tokens;

      if (reportedPrompt != null || reportedCompletion != null) {
        const inTokens = reportedPrompt ?? 0;
        const outTokens = reportedCompletion ?? 0;
        result.usage = {
          ...reportedUsage,
          prompt_tokens: inTokens,
          completion_tokens: outTokens,
          total_tokens: reportedUsage.totalTokens ?? reportedUsage.total_tokens ?? inTokens + outTokens,
        };
      } else {
        let promptTokens = 0;
        for (const message of messages || []) {
          // Tokenizing a multimodal (non-string) part would throw.
          const content = typeof message.content === 'string' ? message.content : '';
          promptTokens += OpenLitHelper.openaiTokens(content, result.model) ?? 0;
        }

        const completionText =
          typeof result.choices[0].message.content === 'string'
            ? result.choices[0].message.content
            : '';
        const completionTokens = OpenLitHelper.openaiTokens(
          completionText,
          result.model
        );

        if (completionTokens) {
          result.usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          };
        }
      }

      args[0].tools = tools;

      const ttft = timestamps.length > 0 ? (timestamps[0] - startTime) / 1000 : 0;
      let tbt = 0;
      if (timestamps.length > 1) {
        const timeDiffs = timestamps.slice(1).map((t, i) => t - timestamps[i]);
        tbt = timeDiffs.reduce((a, b) => a + b, 0) / timeDiffs.length / 1000;
      }

      metricParams = await MistralWrapper._chatCompletionCommonSetter({
        args,
        genAIEndpoint,
        result,
        span,
        ttft,
        tbt,
      });
    };

    let streamError: any = null;
    try {
      for await (const chunk of response) {
        timestamps.push(Date.now());

        const chunkData = chunk.data ?? chunk;

        if (chunkData.usage) {
          reportedUsage = chunkData.usage;
        }

        result.id = chunkData.id || result.id;
        result.created = chunkData.created || result.created;
        result.model = chunkData.model || result.model;

        if (chunkData.choices && chunkData.choices[0]) {
          const chunkFinishReason = chunkData.choices[0].finishReason ?? chunkData.choices[0].finish_reason;
          if (chunkFinishReason) {
            result.choices[0].finish_reason = chunkFinishReason;
          }
          const delta = chunkData.choices[0].delta;
          if (delta?.content) {
            result.choices[0].message.content += delta.content;
          }

          if (delta?.toolCalls || delta?.tool_calls) {
            const deltaTools = delta.toolCalls || delta.tool_calls;

            for (const tool of deltaTools) {
              const idx = tool.index || 0;

              while (toolCalls.length <= idx) {
                toolCalls.push({
                  id: '',
                  type: 'function',
                  function: { name: '', arguments: '' }
                });
              }

              if (tool.id) {
                toolCalls[idx].id = tool.id;
                toolCalls[idx].type = tool.type || 'function';
                if (tool.function?.name) {
                  toolCalls[idx].function.name = tool.function.name;
                }
                if (tool.function?.arguments) {
                  toolCalls[idx].function.arguments = tool.function.arguments;
                }
              } else if (tool.function?.arguments) {
                toolCalls[idx].function.arguments += tool.function.arguments;
              }
            }

            tools = true;
          }
        }

        yield chunk;
      }
    } catch (e: any) {
      streamError = e;
      OpenLitHelper.handleException(span, e);
    } finally {
      // A consumer that breaks out of the stream still needs the usage it
      // already observed; a failed stream keeps its partial usage too.
      try {
        await finalize();
      } catch (e: any) {
        if (!streamError) {
          streamError = e;
        }
      }
      span.end();
      if (metricParams) {
        BaseWrapper.recordMetrics(span, metricParams);
      }
    }

    if (streamError) {
      throw streamError;
    }
    return result;
  }

  static async _chatCompletionCommonSetter({
    args,
    genAIEndpoint,
    result,
    span,
    ttft = 0,
    tbt = 0,
  }: {
    args: any[];
    genAIEndpoint: string;
    result: any;
    span: Span;
    ttft?: number;
    tbt?: number;
  }) {
    const captureContent = OpenlitConfig.captureMessageContent;
    const requestModel = args[0]?.model || 'mistral-small-latest';
    const {
      messages,
      n = 1,
      stop = null,
      temperature = 1,
      user,
      stream = false,
      tools: _tools,
    } = args[0];
    const top_p = args[0].topP ?? args[0].top_p ?? 1;
    const max_tokens = args[0].maxTokens ?? args[0].max_tokens ?? null;
    const seed = args[0].randomSeed ?? args[0].seed ?? null;
    const presence_penalty = args[0].presencePenalty ?? args[0].presence_penalty ?? 0;
    const frequency_penalty = args[0].frequencyPenalty ?? args[0].frequency_penalty ?? 0;

    span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TOP_P, top_p);
    if (max_tokens != null) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, max_tokens);
    }
    span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, temperature);
    if (presence_penalty) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY, presence_penalty);
    }
    if (frequency_penalty) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, frequency_penalty);
    }
    if (seed != null) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_SEED, Number(seed));
    }
    span.setAttribute(SemanticConvention.GEN_AI_REQUEST_IS_STREAM, stream);
    if (stop) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES, Array.isArray(stop) ? stop : [stop]);
    }
    if (n && n !== 1) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT, n);
    }

    if (captureContent) {
      span.setAttribute(SemanticConvention.GEN_AI_INPUT_MESSAGES, OpenLitHelper.buildInputMessages(messages || []));
    }

    span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_ID, result.id);

    const promptTokens = result.usage?.promptTokens ?? result.usage?.prompt_tokens ?? 0;
    const completionTokens = result.usage?.completionTokens ?? result.usage?.completion_tokens ?? 0;

    const responseModel = result.model || requestModel;

    const pricingInfo = OpenlitConfig.pricingInfo || {};

    const inputTokensDetails =
      result.usage?.inputTokensDetails ??
      result.usage?.input_tokens_details ??
      result.usage?.promptTokensDetails ??
      result.usage?.prompt_tokens_details;
    const cacheReadTokens =
      Number(inputTokensDetails?.cachedTokens ?? inputTokensDetails?.cached_tokens) || 0;
    const cacheCreationTokens =
      Number(
        result.usage?.cacheCreationInputTokens ?? result.usage?.cache_creation_input_tokens
      ) || 0;

    // Mistral promptTokens include cached tokens, so the re-priced cache
    // tokens are subtracted from the prompt base (matches the Python SDK).
    const cost = OpenLitHelper.getChatModelCost(
      requestModel,
      pricingInfo,
      promptTokens,
      completionTokens,
      cacheReadTokens,
      cacheCreationTokens,
      true
    );

    MistralWrapper.setBaseSpanAttributes(span, {
      genAIEndpoint,
      model: requestModel,
      user,
      cost,
      aiSystem: MistralWrapper.aiSystem,
      serverAddress: MistralWrapper.serverAddress,
      serverPort: MistralWrapper.serverPort,
    });

    span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_MODEL, responseModel);

    const inputTokens = promptTokens;
    const outputTokens = completionTokens;
    span.setAttribute(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, inputTokens);
    span.setAttribute(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, outputTokens);

    if (cacheReadTokens) {
      span.setAttribute(SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, cacheReadTokens);
    }
    if (cacheCreationTokens) {
      span.setAttribute(
        SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
        cacheCreationTokens
      );
    }

    if (ttft > 0) {
      span.setAttribute(SemanticConvention.GEN_AI_SERVER_TTFT, ttft);
    }
    if (tbt > 0) {
      span.setAttribute(SemanticConvention.GEN_AI_SERVER_TBT, tbt);
    }

    const finishReason = result.choices[0].finishReason ?? result.choices[0].finish_reason;
    if (finishReason) {
      span.setAttribute(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        [finishReason]
      );
    }

    const outputType = typeof result.choices[0].message.content === 'string'
      ? SemanticConvention.GEN_AI_OUTPUT_TYPE_TEXT
      : SemanticConvention.GEN_AI_OUTPUT_TYPE_JSON;
    span.setAttribute(SemanticConvention.GEN_AI_OUTPUT_TYPE, outputType);

    const responseToolCalls =
      result.choices[0].message.toolCalls ?? result.choices[0].message.tool_calls;
    if (responseToolCalls) {
      const toolCalls = responseToolCalls;
      const toolNames = toolCalls.map((t: any) => t.function?.name || '').filter(Boolean);
      const toolIds = toolCalls.map((t: any) => t.id || '').filter(Boolean);
      const toolArgs = toolCalls
        .map((t: any) => {
          const fnArgs = t.function?.arguments;
          return fnArgs && typeof fnArgs !== 'string' ? JSON.stringify(fnArgs) : fnArgs || '';
        })
        .filter(Boolean);

      if (toolNames.length > 0) {
        span.setAttribute(SemanticConvention.GEN_AI_TOOL_NAME, toolNames.join(', '));
      }
      if (toolIds.length > 0) {
        span.setAttribute(SemanticConvention.GEN_AI_TOOL_CALL_ID, toolIds.join(', '));
      }
      if (captureContent && toolArgs.length > 0) {
        span.setAttribute(SemanticConvention.GEN_AI_TOOL_ARGS, toolArgs.join(', '));
      }
    }

    let inputMessagesJson: string | undefined;
    let outputMessagesJson: string | undefined;
    const toolDefinitionsJson = OpenLitHelper.buildToolDefinitions(_tools);
    // Compute system_instructions and version hash regardless of
    // captureContent so versions still group correctly when content
    // capture is disabled.
    const systemInstructionsJson = OpenLitHelper.buildSystemInstructionsFromMessages(
      messages || []
    );
    const versionExtras = MistralWrapper._stampAgentVersion(span, {
      systemInstructionsJson,
      toolDefinitionsJson,
      primaryModel: responseModel || requestModel,
      temperature,
      top_p,
      max_tokens,
    });
    if (captureContent) {
      outputMessagesJson = OpenLitHelper.buildOutputMessages(
        result.choices[0].message.content || '',
        finishReason || 'stop',
        responseToolCalls
      );
      span.setAttribute(SemanticConvention.GEN_AI_OUTPUT_MESSAGES, outputMessagesJson);
      inputMessagesJson = OpenLitHelper.buildInputMessages(messages || []);
      if (systemInstructionsJson) {
        span.setAttribute(SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS, systemInstructionsJson);
      }
    }
    if (toolDefinitionsJson) {
      span.setAttribute(SemanticConvention.GEN_AI_TOOL_DEFINITIONS, toolDefinitionsJson);
    }

    if (!OpenlitConfig.disableEvents) {
      const eventAttrs: Attributes = {
        [SemanticConvention.GEN_AI_OPERATION]: SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        [SemanticConvention.GEN_AI_REQUEST_MODEL]: requestModel,
        [SemanticConvention.GEN_AI_RESPONSE_MODEL]: responseModel,
        [SemanticConvention.SERVER_ADDRESS]: MistralWrapper.serverAddress,
        [SemanticConvention.SERVER_PORT]: MistralWrapper.serverPort,
        [SemanticConvention.GEN_AI_RESPONSE_ID]: result.id,
        [SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON]: [finishReason || 'stop'],
        [SemanticConvention.GEN_AI_OUTPUT_TYPE]: outputType,
        [SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]: inputTokens,
        [SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS]: outputTokens,
        ...versionExtras,
      };
      if (cacheReadTokens) {
        eventAttrs[SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS] = cacheReadTokens;
      }
      if (cacheCreationTokens) {
        eventAttrs[SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS] = cacheCreationTokens;
      }
      if (captureContent) {
        if (inputMessagesJson) eventAttrs[SemanticConvention.GEN_AI_INPUT_MESSAGES] = inputMessagesJson;
        if (outputMessagesJson) eventAttrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES] = outputMessagesJson;
        if (systemInstructionsJson) eventAttrs[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] = systemInstructionsJson;
      }
      if (toolDefinitionsJson) eventAttrs[SemanticConvention.GEN_AI_TOOL_DEFINITIONS] = toolDefinitionsJson;
      OpenLitHelper.emitInferenceEvent(span, eventAttrs);
    }

    return {
      genAIEndpoint,
      model: requestModel,
      user,
      cost,
      aiSystem: MistralWrapper.aiSystem,
    };
  }

  static _patchEmbedding(tracer: Tracer): any {
    const genAIEndpoint = 'mistral.embeddings';

    return (originalMethod: (...args: any[]) => any) => {
      return async function (this: any, ...args: any[]) {
        if (isFrameworkLlmActive()) return originalMethod.apply(this, args);
        const requestModel = args[0]?.model || 'mistral-embed';
        const spanName = `${SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING} ${requestModel}`;
        const effectiveCtx = getFrameworkParentContext() ?? context.active();
        const span = tracer.startSpan(spanName, {
          kind: SpanKind.CLIENT,
          attributes: spanCreationAttrs(SemanticConvention.GEN_AI_OPERATION_TYPE_EMBEDDING, requestModel),
        }, effectiveCtx);
        return context.with(trace.setSpan(effectiveCtx, span), async () => {
          const captureContent = OpenlitConfig.captureMessageContent;
          let metricParams: BaseSpanAttributes | undefined;
          try {
            const response = await originalMethod.apply(this, args);

            const _responseModel = response.model || requestModel;
            const pricingInfo = OpenlitConfig.pricingInfo || {};
            const promptTokens = response.usage?.promptTokens ?? response.usage?.prompt_tokens ?? 0;
            const cost = OpenLitHelper.getEmbedModelCost(requestModel, pricingInfo, promptTokens);

            const { input, inputs, user, encoding_format = 'float' } = args[0];
            const embeddingInput = input ?? inputs;

            MistralWrapper.setBaseSpanAttributes(span, {
              genAIEndpoint,
              model: requestModel,
              user,
              cost,
              aiSystem: MistralWrapper.aiSystem,
              serverAddress: MistralWrapper.serverAddress,
              serverPort: MistralWrapper.serverPort,
            });

            span.setAttribute(SemanticConvention.GEN_AI_REQUEST_IS_STREAM, false);
            span.setAttribute(SemanticConvention.GEN_AI_REQUEST_ENCODING_FORMATS, [encoding_format]);
            if (captureContent && embeddingInput) {
              const formattedInput = typeof embeddingInput === 'string' ? embeddingInput : JSON.stringify(embeddingInput);
              span.setAttribute(SemanticConvention.GEN_AI_INPUT_MESSAGES, formattedInput);
            }

            const embData = response?.data;
            if (Array.isArray(embData) && embData.length > 0 && Array.isArray(embData[0].embedding)) {
              span.setAttribute(SemanticConvention.GEN_AI_EMBEDDINGS_DIMENSION_COUNT, embData[0].embedding.length);
            }

            span.setAttribute(
              SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
              promptTokens
            );

            metricParams = {
              genAIEndpoint,
              model: requestModel,
              user,
              cost,
              aiSystem: MistralWrapper.aiSystem,
            };

            return response;
          } catch (e: any) {
            OpenLitHelper.handleException(span, e);
            throw e;
          } finally {
            span.end();
            if (metricParams) {
              BaseWrapper.recordMetrics(span, metricParams);
            }
          }
        });
      };
    };
  }
}

export default MistralWrapper;
