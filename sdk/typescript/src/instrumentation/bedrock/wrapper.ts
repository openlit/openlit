import { Span, SpanKind, Tracer, context, trace, Attributes } from '@opentelemetry/api';
import OpenlitConfig from '../../config';
import OpenLitHelper, {
  isFrameworkLlmActive,
  getFrameworkParentContext,
  getCurrentAgentVersion,
} from '../../helpers';
import SemanticConvention from '../../semantic-convention';
import BaseWrapper, { BaseSpanAttributes } from '../base-wrapper';

function mapFinishReason(stopReason: string): string {
  const map: Record<string, string> = {
    end_turn: 'stop',
    max_tokens: 'max_tokens',
    stop_sequence: 'stop',
    tool_use: 'tool_calls',
    content_filtered: 'content_filter',
    guardrail_intervention: 'content_filter',
  };
  return map[stopReason] || stopReason;
}

function spanCreationAttrs(
  operationName: string,
  requestModel: string
): Attributes {
  return {
    [SemanticConvention.GEN_AI_OPERATION]: operationName,
    [SemanticConvention.GEN_AI_PROVIDER_NAME_OTEL]: SemanticConvention.GEN_AI_SYSTEM_AWS_BEDROCK,
    [SemanticConvention.GEN_AI_REQUEST_MODEL]: requestModel,
    [SemanticConvention.SERVER_ADDRESS]: BedrockWrapper.serverAddress,
    [SemanticConvention.SERVER_PORT]: BedrockWrapper.serverPort,
  };
}

/**
 * Convert Bedrock message content blocks ({text: "..."}) to the format
 * expected by OpenLitHelper.buildInputMessages ({type: "text", text: "..."}).
 */
function convertBedrockMessages(messages: any[]): any[] {
  return (messages || []).map((m: any) => {
    const role = m.role || 'user';
    const content = m.content;
    if (!Array.isArray(content)) {
      return { role, content: typeof content === 'string' ? content : '' };
    }
    return {
      role,
      content: content.map((c: any) => {
        if (c.text !== undefined) return { type: 'text', text: c.text };
        if (c.toolUse) {
          return {
            type: 'tool_use',
            id: c.toolUse.toolUseId || '',
            name: c.toolUse.name || '',
            input: c.toolUse.input || {},
          };
        }
        if (c.toolResult) {
          const rc = c.toolResult.content;
          return {
            type: 'tool_result',
            tool_use_id: c.toolResult.toolUseId || '',
            content: typeof rc === 'string' ? rc : JSON.stringify(rc || ''),
          };
        }
        return c;
      }),
    };
  });
}

class BedrockWrapper extends BaseWrapper {
  static aiSystem = SemanticConvention.GEN_AI_SYSTEM_AWS_BEDROCK;
  static serverAddress = 'bedrock-runtime.amazonaws.com';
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
          provider: SemanticConvention.GEN_AI_SYSTEM_AWS_BEDROCK,
        },
        providers: [SemanticConvention.GEN_AI_SYSTEM_AWS_BEDROCK],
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

  static _patchSend(tracer: Tracer): any {
    return (originalMethod: (...args: any[]) => any) => {
      return async function (this: any, ...args: any[]) {
        if (isFrameworkLlmActive()) return originalMethod.apply(this, args);
        const command = args[0];
        if (!command) return originalMethod.apply(this, args);

        const commandName = command.constructor?.name || '';

        if (commandName === 'ConverseCommand') {
          return BedrockWrapper._handleConverseCommand(tracer, originalMethod, this, args);
        }
        if (commandName === 'ConverseStreamCommand') {
          return BedrockWrapper._handleConverseStreamCommand(tracer, originalMethod, this, args);
        }

        return originalMethod.apply(this, args);
      };
    };
  }

  static async _handleConverseCommand(
    tracer: Tracer,
    originalMethod: any,
    instance: any,
    args: any[]
  ): Promise<any> {
    const command = args[0];
    const input = command.input || {};
    const modelId = input.modelId || 'amazon.titan-text-express-v1';
    const genAIEndpoint = 'bedrock.converse';

    const spanName = `${SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} ${modelId}`;
    const effectiveCtx = getFrameworkParentContext() ?? context.active();
    const span = tracer.startSpan(spanName, {
      kind: SpanKind.CLIENT,
      attributes: spanCreationAttrs(SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, modelId),
    }, effectiveCtx);

    return context
      .with(trace.setSpan(effectiveCtx, span), async () => {
        return originalMethod.apply(instance, args);
      })
      .then((response: any) => {
        return BedrockWrapper._converseComplete({ input, genAIEndpoint, response, span, modelId });
      })
      .catch((e: any) => {
        OpenLitHelper.handleException(span, e);
        BaseWrapper.recordMetrics(span, {
          genAIEndpoint,
          model: modelId,
          aiSystem: BedrockWrapper.aiSystem,
          serverAddress: BedrockWrapper.serverAddress,
          serverPort: BedrockWrapper.serverPort,
          errorType: e?.constructor?.name || '_OTHER',
        });
        span.end();
        throw e;
      });
  }

  static async _converseComplete({
    input,
    genAIEndpoint,
    response,
    span,
    modelId,
  }: {
    input: any;
    genAIEndpoint: string;
    response: any;
    span: Span;
    modelId: string;
  }): Promise<any> {
    let metricParams;
    try {
      metricParams = BedrockWrapper._converseCommonSetter({
        input,
        genAIEndpoint,
        result: response,
        span,
        modelId,
        isStream: false,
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

  static async _handleConverseStreamCommand(
    tracer: Tracer,
    originalMethod: any,
    instance: any,
    args: any[]
  ): Promise<any> {
    const command = args[0];
    const input = command.input || {};
    const modelId = input.modelId || 'amazon.titan-text-express-v1';
    const genAIEndpoint = 'bedrock.converse_stream';
    const startTime = Date.now();

    const spanName = `${SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT} ${modelId}`;
    const effectiveCtx = getFrameworkParentContext() ?? context.active();
    const span = tracer.startSpan(spanName, {
      kind: SpanKind.CLIENT,
      attributes: spanCreationAttrs(SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT, modelId),
    }, effectiveCtx);

    let response: any;
    try {
      response = await context.with(trace.setSpan(effectiveCtx, span), () =>
        originalMethod.apply(instance, args)
      );
    } catch (e: any) {
      OpenLitHelper.handleException(span, e);
      BaseWrapper.recordMetrics(span, {
        genAIEndpoint,
        model: modelId,
        aiSystem: BedrockWrapper.aiSystem,
        serverAddress: BedrockWrapper.serverAddress,
        serverPort: BedrockWrapper.serverPort,
        errorType: e?.constructor?.name || '_OTHER',
      });
      span.end();
      throw e;
    }

    let finishReason = 'stop';
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    const contentBlocks = new Map<
      number,
      { text: string } | { id: string; name: string; args: string; done: boolean }
    >();
    let streamErrorType: string | undefined;
    let stopReasonSeen = false;
    const timestamps: number[] = [];

    const originalStream: AsyncIterable<any> = response.stream;

    async function* wrappedStream() {
      try {
        for await (const event of originalStream) {
          timestamps.push(Date.now());

          const deltaIndex = event.contentBlockDelta?.contentBlockIndex ?? 0;
          if (event.contentBlockDelta?.delta?.text) {
            const existing = contentBlocks.get(deltaIndex);
            if (existing && 'text' in existing) {
              existing.text += event.contentBlockDelta.delta.text;
            } else if (!existing) {
              contentBlocks.set(deltaIndex, { text: event.contentBlockDelta.delta.text });
            }
          }
          const toolStart = event.contentBlockStart?.start?.toolUse;
          if (toolStart) {
            contentBlocks.set(event.contentBlockStart.contentBlockIndex ?? 0, {
              id: toolStart.toolUseId || '',
              name: toolStart.name || '',
              args: '',
              done: false,
            });
          }
          const toolDelta = event.contentBlockDelta?.delta?.toolUse;
          if (toolDelta?.input) {
            const block = contentBlocks.get(deltaIndex);
            if (block && 'args' in block) block.args += toolDelta.input;
          }
          if (event.contentBlockStop) {
            const block = contentBlocks.get(event.contentBlockStop.contentBlockIndex ?? 0);
            if (block && 'args' in block) block.done = true;
          }
          if (event.messageStop?.stopReason) {
            finishReason = mapFinishReason(event.messageStop.stopReason);
            stopReasonSeen = true;
          }
          if (event.metadata?.usage) {
            inputTokens = event.metadata.usage.inputTokens || 0;
            outputTokens = event.metadata.usage.outputTokens || 0;
            cacheReadTokens = event.metadata.usage.cacheReadInputTokens || 0;
            cacheWriteTokens = event.metadata.usage.cacheWriteInputTokens || 0;
          }

          yield event;
        }
      } catch (e: any) {
        streamErrorType = e?.constructor?.name || '_OTHER';
        try {
          OpenLitHelper.handleException(span, e);
        } catch { /* ignore telemetry errors */ }
        throw e;
      } finally {
        let metricParams: BaseSpanAttributes | undefined;
        try {
          const ttft = timestamps.length > 0 ? (timestamps[0] - startTime) / 1000 : 0;
          let tbt = 0;
          if (timestamps.length > 1) {
            const timeDiffs = timestamps.slice(1).map((t, i) => t - timestamps[i]);
            tbt = timeDiffs.reduce((a, b) => a + b, 0) / timeDiffs.length / 1000;
          }

          const content: any[] = [];
          for (const block of contentBlocks.values()) {
            if ('text' in block) {
              content.push({ text: block.text });
            } else if (block.done) {
              let parsedInput = {};
              try { parsedInput = JSON.parse(block.args || '{}'); } catch { parsedInput = {}; }
              content.push({ toolUse: { toolUseId: block.id, name: block.name, input: parsedInput } });
            }
          }

          const result = {
            output: { message: { content } },
            stopReason: streamErrorType && !stopReasonSeen ? 'error' : finishReason,
            usage: {
              inputTokens,
              outputTokens,
              cacheReadInputTokens: cacheReadTokens,
              cacheWriteInputTokens: cacheWriteTokens,
            },
            $metadata: response.$metadata,
          };

          metricParams = BedrockWrapper._converseCommonSetter({
            input,
            genAIEndpoint,
            result,
            span,
            modelId,
            isStream: true,
            ttft,
            tbt,
            errorType: streamErrorType,
          });
        } catch { /* ignore telemetry errors in finally */ }
        span.end();
        try {
          if (streamErrorType) {
            BaseWrapper.recordMetrics(span, {
              genAIEndpoint,
              model: modelId,
              aiSystem: BedrockWrapper.aiSystem,
              serverAddress: BedrockWrapper.serverAddress,
              serverPort: BedrockWrapper.serverPort,
              ...metricParams,
              errorType: streamErrorType,
            });
          } else if (metricParams) {
            BaseWrapper.recordMetrics(span, metricParams);
          }
        } catch { /* ignore telemetry errors */ }
      }
    }

    return { ...response, stream: wrappedStream() };
  }

  static _converseCommonSetter({
    input,
    genAIEndpoint,
    result,
    span,
    modelId,
    isStream,
    ttft = 0,
    tbt = 0,
    errorType,
  }: {
    input: any;
    genAIEndpoint: string;
    result: any;
    span: Span;
    modelId: string;
    isStream: boolean;
    ttft?: number;
    tbt?: number;
    errorType?: string;
  }): BaseSpanAttributes {
    const captureContent = OpenlitConfig.captureMessageContent;
    const inferenceConfig = input.inferenceConfig || {};

    if (inferenceConfig.temperature !== undefined) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, inferenceConfig.temperature);
    }
    if (inferenceConfig.topP !== undefined) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TOP_P, inferenceConfig.topP);
    }
    if (inferenceConfig.topK !== undefined) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TOP_K, inferenceConfig.topK);
    }
    if (inferenceConfig.maxTokens != null) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, inferenceConfig.maxTokens);
    }
    if (inferenceConfig.stopSequences) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES, inferenceConfig.stopSequences);
    }
    if (inferenceConfig.frequencyPenalty) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, inferenceConfig.frequencyPenalty);
    }
    if (inferenceConfig.presencePenalty) {
      span.setAttribute(SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY, inferenceConfig.presencePenalty);
    }
    span.setAttribute(SemanticConvention.GEN_AI_REQUEST_IS_STREAM, isStream);

    const usage = result.usage || {};
    const inputTokens = usage.inputTokens || 0;
    const outputTokens = usage.outputTokens || 0;
    const cacheReadTokens = usage.cacheReadInputTokens || 0;
    const cacheWriteTokens = usage.cacheWriteInputTokens || 0;

    const responseModel = modelId;
    const finishReason = mapFinishReason(result.stopReason || 'stop');

    // Bedrock Converse reports inputTokens exclusive of cache read/write.
    const pricingInfo = OpenlitConfig.pricingInfo || {};
    const cost = OpenLitHelper.getChatModelCost(
      modelId,
      pricingInfo,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      false
    );

    BedrockWrapper.setBaseSpanAttributes(span, {
      genAIEndpoint,
      model: modelId,
      cost,
      aiSystem: BedrockWrapper.aiSystem,
      serverAddress: BedrockWrapper.serverAddress,
      serverPort: BedrockWrapper.serverPort,
      errorType,
    });

    span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_MODEL, responseModel);

    const requestId = result.$metadata?.requestId;
    if (requestId) {
      span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_ID, requestId);
    }

    span.setAttribute(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, inputTokens);
    span.setAttribute(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, outputTokens);

    if (cacheReadTokens > 0) {
      span.setAttribute(SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS, cacheReadTokens);
    }
    if (cacheWriteTokens > 0) {
      span.setAttribute(SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS, cacheWriteTokens);
    }

    if (ttft > 0) {
      span.setAttribute(SemanticConvention.GEN_AI_SERVER_TTFT, ttft);
    }
    if (tbt > 0) {
      span.setAttribute(SemanticConvention.GEN_AI_SERVER_TBT, tbt);
    }

    span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON, [finishReason]);

    const outputText =
      result.output?.message?.content?.map((c: any) => c.text || '').join('') || '';
    const contentBlocks = result.output?.message?.content || [];
    const toolCalls = contentBlocks
      .filter((c: any) => c.toolUse)
      .map((c: any) => ({
        id: c.toolUse.toolUseId || '',
        name: c.toolUse.name || '',
        arguments: c.toolUse.input || {},
      }));

    const outputType = toolCalls.length > 0
      ? SemanticConvention.GEN_AI_OUTPUT_TYPE_JSON
      : SemanticConvention.GEN_AI_OUTPUT_TYPE_TEXT;
    span.setAttribute(SemanticConvention.GEN_AI_OUTPUT_TYPE, outputType);

    if (toolCalls.length > 0) {
      const toolNames = toolCalls.map((t: any) => t.name).filter(Boolean);
      const toolIds = toolCalls.map((t: any) => t.id).filter(Boolean);
      const toolArgs = toolCalls
        .map((t: any) => (typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments)))
        .filter(Boolean);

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

    const messages = convertBedrockMessages(input.messages || []);
    const systemBlock = input.system || [];
    const systemParts: any[] = [];
    if (Array.isArray(systemBlock)) {
      for (const item of systemBlock) {
        if (item?.text) {
          systemParts.push({ type: 'text', content: item.text });
        }
      }
    }

    // Bedrock Converse API expresses tools as
    // `toolConfig.tools: [{ toolSpec: { name, description, inputSchema: { json } } }, ...]`.
    // Normalize to the flat shape understood by `buildToolDefinitions`.
    let bedrockToolDefs: any[] | undefined;
    const rawBedrockTools = input.toolConfig?.tools;
    if (Array.isArray(rawBedrockTools)) {
      bedrockToolDefs = rawBedrockTools
        .map((tool: any) => {
          const spec = tool?.toolSpec ?? tool;
          if (!spec || typeof spec !== 'object') return null;
          return {
            name: spec.name ?? '',
            description: spec.description ?? '',
            parameters:
              spec.inputSchema?.json ?? spec.inputSchema ?? spec.parameters ?? {},
          };
        })
        .filter((t: any) => t && t.name);
    }
    const toolDefinitionsJson = OpenLitHelper.buildToolDefinitions(bedrockToolDefs);

    let inputMessagesJson: string | undefined;
    let outputMessagesJson: string | undefined;
    // Compute system_instructions and version hash regardless of
    // captureContent so versions still group correctly when content
    // capture is disabled.
    const systemInstructionsJson =
      systemParts.length > 0 ? JSON.stringify(systemParts) : undefined;
    const versionExtras = BedrockWrapper._stampAgentVersion(span, {
      systemInstructionsJson,
      toolDefinitionsJson,
      primaryModel: responseModel || modelId,
      temperature: inferenceConfig.temperature ?? null,
      top_p: inferenceConfig.topP ?? null,
      max_tokens: inferenceConfig.maxTokens ?? null,
    });

    if (captureContent) {
      inputMessagesJson = OpenLitHelper.buildInputMessages(messages);
      span.setAttribute(SemanticConvention.GEN_AI_INPUT_MESSAGES, inputMessagesJson);

      if (systemInstructionsJson) {
        span.setAttribute(
          SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS,
          systemInstructionsJson
        );
      }

      outputMessagesJson = OpenLitHelper.buildOutputMessages(
        outputText,
        finishReason,
        toolCalls.length > 0 ? toolCalls : undefined
      );
      span.setAttribute(SemanticConvention.GEN_AI_OUTPUT_MESSAGES, outputMessagesJson);
    }
    if (toolDefinitionsJson) {
      span.setAttribute(SemanticConvention.GEN_AI_TOOL_DEFINITIONS, toolDefinitionsJson);
    }

    if (!OpenlitConfig.disableEvents) {
      const eventAttrs: Attributes = {
        [SemanticConvention.GEN_AI_OPERATION]: SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        [SemanticConvention.GEN_AI_REQUEST_MODEL]: modelId,
        [SemanticConvention.GEN_AI_RESPONSE_MODEL]: responseModel,
        [SemanticConvention.SERVER_ADDRESS]: BedrockWrapper.serverAddress,
        [SemanticConvention.SERVER_PORT]: BedrockWrapper.serverPort,
        [SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON]: [finishReason],
        [SemanticConvention.GEN_AI_OUTPUT_TYPE]: outputType,
        [SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]: inputTokens,
        [SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS]: outputTokens,
        ...versionExtras,
      };
      if (requestId) {
        eventAttrs[SemanticConvention.GEN_AI_RESPONSE_ID] = requestId;
      }
      if (captureContent) {
        if (inputMessagesJson) eventAttrs[SemanticConvention.GEN_AI_INPUT_MESSAGES] = inputMessagesJson;
        if (outputMessagesJson) eventAttrs[SemanticConvention.GEN_AI_OUTPUT_MESSAGES] = outputMessagesJson;
        if (systemInstructionsJson) {
          eventAttrs[SemanticConvention.GEN_AI_SYSTEM_INSTRUCTIONS] = systemInstructionsJson;
        }
      }
      if (toolDefinitionsJson) eventAttrs[SemanticConvention.GEN_AI_TOOL_DEFINITIONS] = toolDefinitionsJson;
      OpenLitHelper.emitInferenceEvent(span, eventAttrs);
    }

    return {
      genAIEndpoint,
      model: modelId,
      cost,
      aiSystem: BedrockWrapper.aiSystem,
    };
  }
}

export default BedrockWrapper;
