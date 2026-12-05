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
            const isStream = args[0]?.stream === true || typeof response[Symbol.asyncIterator] === 'function';

            if (isStream) {
              return OpenLitHelper.createStreamProxy(
                response,
                MistralWrapper._chatCompletionGenerator({
                  args,
                  genAIEndpoint,
                  response,
                  span,
                })
              );
            }

            return MistralWrapper._chatCompletion({ args, genAIEndpoint, response, span });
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

    try {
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
      let chunkUsage: any = null;

      for await (const chunk of response) {
        timestamps.push(Date.now());

        const chunkData = chunk.data ?? chunk;

        if (chunkData.usage) {
          chunkUsage = chunkData.usage;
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

      if (toolCalls.length > 0) {
        result.choices[0].message = {
          ...result.choices[0].message,
          tool_calls: toolCalls
        } as any;
      }

      let promptTokens = 0;
      let completionTokens = 0;
      // Only estimate when the provider did not report usage: tokenizing a
      // non-string (multimodal) message would otherwise throw.
      if (!chunkUsage) {
        for (const message of messages || []) {
          const content = typeof message.content === 'string' ? message.content : '';
          promptTokens += OpenLitHelper.openaiTokens(content, result.model) ?? 0;
        }
        const completionText =
          typeof result.choices[0].message.content === 'string'
            ? result.choices[0].message.content
            : '';
        completionTokens =
          OpenLitHelper.openaiTokens(completionText, result.model) ?? 0;
      }

      const reportedUsage = chunkUsage;
      if (reportedUsage) {
        const reportedPrompt =
          reportedUsage.promptTokens ?? reportedUsage.prompt_tokens ?? 0;
        const reportedCompletion =
          reportedUsage.completionTokens ?? reportedUsage.completion_tokens ?? 0;
        result.usage = {
          prompt_tokens: reportedPrompt,
          completion_tokens: reportedCompletion,
          total_tokens:
            reportedUsage.totalTokens ??
            reportedUsage.total_tokens ??
            reportedPrompt + reportedCompletion,
        };
      } else if (promptTokens || completionTokens) {
        result.usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        };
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

      return result;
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
      frequency_penalty = 0,
      frequencyPenalty = undefined,
      max_tokens = null,
      maxTokens = null,
      n = 1,
      presence_penalty = 0,
      presencePenalty = undefined,
      randomSeed = null,
      seed = null,
      stop = null,
      temperature = 1,
      top_p,
      topP = undefined,
      user,
      stream = false,
      tools: _tools,
    } = args[0];

    const requestTopP = topP ?? top_p;
    span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TOP_P, requestTopP ?? 1);
    const requestMaxTokens = maxTokens ?? max_tokens;
    if (requestMaxTokens != null) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, requestMaxTokens);
    }
    span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, temperature);
    const requestPresencePenalty = presencePenalty ?? presence_penalty;
    if (requestPresencePenalty) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY, requestPresencePenalty);
    }
    const requestFrequencyPenalty = frequencyPenalty ?? frequency_penalty;
    if (requestFrequencyPenalty) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, requestFrequencyPenalty);
    }
    const requestSeed = randomSeed ?? seed;
    if (requestSeed != null) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_SEED, Number(requestSeed));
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

    const cost = OpenLitHelper.getChatModelCost(
      requestModel,
      pricingInfo,
      promptTokens,
      completionTokens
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

    const messageToolCalls =
      result.choices[0].message.toolCalls ?? result.choices[0].message.tool_calls;
    const normalizedToolCalls = messageToolCalls?.map((tool: any) => ({
      ...tool,
      function: {
        ...tool.function,
        arguments:
          typeof tool.function?.arguments === 'string'
            ? tool.function.arguments
            : JSON.stringify(tool.function?.arguments ?? {}),
      },
    }));

    if (normalizedToolCalls) {
      const toolNames = normalizedToolCalls.map((t: any) => t.function?.name || '').filter(Boolean);
      const toolIds = normalizedToolCalls.map((t: any) => t.id || '').filter(Boolean);
      const toolArgs = normalizedToolCalls.map((t: any) => t.function?.arguments || '').filter(Boolean);

      if (toolNames.length > 0) {
        span.setAttribute(SemanticConvention.GEN_AI_TOOL_NAME, toolNames.join(', '));
      }
      if (toolIds.length > 0) {
        span.setAttribute(SemanticConvention.GEN_AI_TOOL_CALL_ID, toolIds.join(', '));
      }
      if (toolArgs.length > 0) {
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
      top_p: requestTopP,
      max_tokens: requestMaxTokens,
    });
    if (captureContent) {
      outputMessagesJson = OpenLitHelper.buildOutputMessages(
        result.choices[0].message.content || '',
        finishReason || 'stop',
        normalizedToolCalls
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
