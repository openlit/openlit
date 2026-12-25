import { Span, trace } from '@opentelemetry/api';
import CohereWrapper from '../cohere/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import BaseWrapper from '../base-wrapper';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../../src/config');
jest.mock('../../../src/helpers');
jest.mock('../../../src/instrumentation/base-wrapper');

const mockTracer = trace.getTracer('test-tracer');

describe('CohereWrapper', () => {
  let span: Span;

  beforeEach(() => {
    span = mockTracer.startSpan('test-span');
    span.setAttribute = jest.fn();
    span.addEvent = jest.fn();
    jest.clearAllMocks();
  });

  afterEach(() => {
    span.end();
  });

  describe('_chat', () => {
    it('should call recordMetrics after span ends', async () => {
      const mockArgs = [{ model: 'command-r-plus', message: 'test message' }];
      const mockResponse = {
        response_id: '123',
        text: 'response text',
        finishReason: 'stop',
        meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
      };
      const mockGenAIEndpoint = 'cohere.chat';

      jest
        .spyOn(CohereWrapper, '_chatCommonSetter')
        .mockImplementationOnce(async ({ genAIEndpoint, span: s }) => {
          s.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, 1);

          return {
            genAIEndpoint,
            model: 'command-r-plus',
            user: 'test-user',
            cost: 0.5,
            aiSystem: 'cohere',
          };
        });

      await CohereWrapper._chat({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        response: mockResponse,
        span,
      });

      expect(BaseWrapper.recordMetrics).toHaveBeenCalledWith(span, {
        genAIEndpoint: mockGenAIEndpoint,
        model: 'command-r-plus',
        user: 'test-user',
        cost: 0.5,
        aiSystem: 'cohere',
      });
    });

    it('should rethrow errors from _chatCommonSetter', async () => {
      const mockArgs = [{ model: 'command-r-plus', message: 'test message' }];
      const mockResponse = {
        response_id: '123',
        meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
      };

      jest.spyOn(CohereWrapper, '_chatCommonSetter').mockRejectedValue(new Error('Test error'));

      await expect(
        CohereWrapper._chat({
          args: mockArgs,
          genAIEndpoint: 'cohere.chat',
          response: mockResponse,
          span,
        })
      ).rejects.toThrow('Test error');
    });
  });

  describe('_chatGenerator', () => {
    it('should call recordMetrics after span ends in generator', async () => {
      const mockArgs = [{ model: 'command-r-plus', message: 'test message' }];
      const mockResponse = async function* () {
        yield { eventType: 'stream', response: { response_id: '123' } };
        yield {
          eventType: 'stream-end',
          response: {
            response_id: '123',
            text: 'response text',
            finishReason: 'stop',
            meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
          },
        };
      }();
      const mockGenAIEndpoint = 'cohere.chat';

      jest.spyOn(CohereWrapper, '_chatCommonSetter').mockResolvedValue({
        genAIEndpoint: mockGenAIEndpoint,
        model: 'command-r-plus',
        user: 'test-user',
        cost: 0.5,
        aiSystem: 'cohere',
      });

      const generator = CohereWrapper._chatGenerator({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        response: mockResponse,
        span,
      });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _ of generator) {
        // Consume generator without using the value
      }

      expect(BaseWrapper.recordMetrics).toHaveBeenCalledWith(span, {
        genAIEndpoint: mockGenAIEndpoint,
        model: 'command-r-plus',
        user: 'test-user',
        cost: 0.5,
        aiSystem: 'cohere',
      });
    });
  });

  describe('_chatCommonSetter', () => {
    it('should set span attributes and return metric parameters', async () => {
      const mockArgs = [
        {
          model: 'command-r-plus',
          message: 'test message',
          max_tokens: 100,
          temperature: 0.7,
          p: 0.9,
          k: 5,
          frequency_penalty: 0.5,
          presence_penalty: 0.3,
          seed: 42,
          stop_sequences: ['END'],
        },
      ];
      const mockResult = {
        response_id: '123',
        meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
        text: 'response text',
        finishReason: 'stop',
      };
      const mockGenAIEndpoint = 'cohere.chat';

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      const metricParams = await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_TOP_P,
        0.9
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_TOP_K,
        5
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        100
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_TEMPERATURE,
        0.7
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
        0.3
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        0.5
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_SEED,
        42
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_IS_STREAM,
        false
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
        ['END']
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_MODEL,
        'command-r-plus'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        ['stop']
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        'text'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
        10
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        20
      );
      expect(metricParams).toEqual({
        genAIEndpoint: mockGenAIEndpoint,
        model: 'command-r-plus',
        user: undefined,
        cost: 0.5,
        aiSystem: 'cohere',
      });
    });

    it('should record camelCase request parameters from the Cohere SDK', async () => {
      const mockArgs = [
        {
          model: 'command-r-plus',
          message: 'test message',
          maxTokens: 64,
          frequencyPenalty: 0.4,
          presencePenalty: 0.2,
          stopSequences: ['END'],
        },
      ];
      const mockResult = {
        response_id: '123',
        meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
        text: 'response text',
        finishReason: 'stop',
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'cohere.chat',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        64
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
        ['END']
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        0.4
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
        0.2
      );
    });

    it('should prefer camelCase over snake_case request parameters', async () => {
      const mockArgs = [
        {
          model: 'command-r-plus',
          message: 'test message',
          maxTokens: 64,
          max_tokens: 10,
          frequencyPenalty: 0,
          frequency_penalty: 0.9,
          presencePenalty: 0,
          presence_penalty: 0.7,
        },
      ];
      const mockResult = {
        response_id: '123',
        meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
        text: 'response text',
        finishReason: 'stop',
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'cohere.chat',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        64
      );
      expect(span.setAttribute).not.toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        10
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        0
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY,
        0
      );
    });

    it('should record and hash a p of 0 as 0', async () => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);
      const stamp = jest.spyOn(CohereWrapper, '_stampAgentVersion');

      await CohereWrapper._chatCommonSetter({
        args: [{ model: 'command-r-plus', message: 'test message', p: 0 }],
        genAIEndpoint: 'cohere.chat',
        result: {
          response_id: '123',
          meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
          text: 'response text',
          finishReason: 'stop',
        },
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0);
      expect(stamp).toHaveBeenCalledWith(span, expect.objectContaining({ top_p: 0 }));
    });

    it('should record the values sent even if the options object is mutated mid-call', async () => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);
      const options: Record<string, unknown> = {
        model: 'command-r-plus',
        message: 'test message',
        maxTokens: 64,
        frequencyPenalty: 0.4,
      };
      const original = jest.fn(async (opts: Record<string, unknown>) => {
        opts.maxTokens = 10;
        opts.frequencyPenalty = 0.9;
        return {
          response_id: '123',
          meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
          text: 'response text',
          finishReason: 'stop',
        };
      });
      const tracer = { startSpan: jest.fn().mockReturnValue(span) } as any;

      await CohereWrapper._patchChat(tracer)(original)(options);

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 64);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, 0.4);
      expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 10);
      expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, 0.9);
    });

    it('should record the values sent even if the options object is mutated mid-stream', async () => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);
      jest
        .spyOn(OpenLitHelper, 'createStreamProxy')
        .mockImplementation(async (_stream: any, generator: any) => generator);
      const options: Record<string, unknown> = {
        model: 'command-r-plus',
        message: 'test message',
        maxTokens: 64,
        frequencyPenalty: 0.4,
      };
      const original = jest.fn(async (opts: Record<string, unknown>) =>
        (async function* () {
          opts.maxTokens = 10;
          opts.frequencyPenalty = 0.9;
          yield {
            eventType: 'stream-end',
            response: {
              response_id: '123',
              meta: { billedUnits: { inputTokens: 10, outputTokens: 20 } },
              text: 'response text',
              finishReason: 'COMPLETE',
            },
          };
        })()
      );
      const tracer = { startSpan: jest.fn().mockReturnValue(span) } as any;

      const stream = await CohereWrapper._patchChatStream(tracer)(original)(options);
      for await (const _chunk of stream) {
        void _chunk;
      }

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 64);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, 0.4);
      expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 10);
      expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, 0.9);
    });

    it('should record the response id from responseId', async () => {
      const mockArgs = [{ model: 'command-r-plus', message: 'test' }];
      const mockResult = {
        responseId: 'abc',
        meta: { billedUnits: { inputTokens: 5, outputTokens: 10 } },
        text: 'ok',
        finishReason: 'stop',
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

      await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'cohere.chat',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_ID,
        'abc'
      );
    });

    it('should prefer responseId over response_id', async () => {
      const mockArgs = [{ model: 'command-r-plus', message: 'test' }];
      const mockResult = {
        responseId: 'abc',
        response_id: 'legacy',
        meta: { billedUnits: { inputTokens: 5, outputTokens: 10 } },
        text: 'ok',
        finishReason: 'stop',
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

      await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'cohere.chat',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_ID,
        'abc'
      );
    });

    it('should handle tool calls properly', async () => {
      const mockArgs = [
        {
          model: 'command-r-plus',
          message: 'what is the weather?',
          tools: [{ type: 'function', function: { name: 'get_weather' } }],
        },
      ];
      const mockResult = {
        response_id: '456',
        meta: { billedUnits: { inputTokens: 15, outputTokens: 25 } },
        text: '',
        finishReason: 'tool_use',
        toolCalls: [
          {
            id: 'call_abc',
            name: 'get_weather',
            arguments: '{"location":"SF"}',
          },
        ],
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.3);

      await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'cohere.chat',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_NAME,
        'get_weather'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_CALL_ID,
        'call_abc'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_ARGS,
        '{"location":"SF"}'
      );
    });

    it('should not set sentinel values for optional parameters', async () => {
      const mockArgs = [{ model: 'command-r-plus', message: 'test' }];
      const mockResult = {
        response_id: '789',
        meta: { billedUnits: { inputTokens: 5, outputTokens: 10 } },
        text: 'ok',
        finishReason: 'stop',
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

      await CohereWrapper._chatCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'cohere.chat',
        result: mockResult,
        span,
      });

      const setAttrCalls = (span.setAttribute as jest.Mock).mock.calls;
      const attrKeys = setAttrCalls.map((call: any[]) => call[0]);

      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_SEED);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_TOP_K);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_TOTAL_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE);
    });

    describe('error handling', () => {
      it('should not call recordMetrics and handle the error properly', async () => {
        const mockArgs = [{ model: 'command-r-plus', message: 'test', max_tokens: 100, temperature: 0.7 }];
        const mockGenAIEndpoint = 'cohere.chat';
        const mockError = new Error('Test error');

        jest.spyOn(CohereWrapper, '_chatCommonSetter').mockRejectedValue(mockError);

        await expect(
          CohereWrapper._chatCommonSetter({
            args: mockArgs,
            genAIEndpoint: mockGenAIEndpoint,
            result: {},
            span,
          })
        ).rejects.toThrow('Test error');

        expect(BaseWrapper.recordMetrics).not.toHaveBeenCalled();
      });
    });
  });

  describe('cache token usage', () => {
    async function callSetter(result: any) {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.3);

      await CohereWrapper._chatCommonSetter({
        args: [{ model: 'command-r', message: 'Ping' }],
        genAIEndpoint: 'cohere.chat',
        result,
        span,
      });
    }

    it('reports cached tokens from usage.cached_tokens (matches Python)', async () => {
      await callSetter({
        text: 'Pong',
        usage: { billed_units: { input_tokens: 30, output_tokens: 9 }, cached_tokens: 18 },
      });

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 30);
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        18
      );
    });

    it('falls back to meta.cached_tokens', async () => {
      await callSetter({
        text: 'Pong',
        meta: { billedUnits: { inputTokens: 30, outputTokens: 9 }, cached_tokens: 4 },
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        4
      );
    });

    it('falls through a reported zero to a positive later field (matches Python or-chain)', async () => {
      await callSetter({
        text: 'Pong',
        usage: { billed_units: { input_tokens: 30, output_tokens: 9 }, cached_tokens: 0 },
        meta: { cached_tokens: 4 },
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        4
      );
    });

    it('passes cached tokens to the cost calculation as part of billed input', async () => {
      await callSetter({
        text: 'Pong',
        usage: { billed_units: { input_tokens: 30, output_tokens: 9 }, cached_tokens: 18 },
      });

      expect(OpenLitHelper.getChatModelCost).toHaveBeenCalledWith(
        'command-r',
        expect.anything(),
        30,
        9,
        18,
        0,
        true
      );
    });

    it('adds cached tokens to the inference event', async () => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = false;
      (OpenlitConfig as any).captureMessageContent = false;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.3);
      const emit = jest.spyOn(OpenLitHelper, 'emitInferenceEvent').mockImplementation(() => {});

      await CohereWrapper._chatCommonSetter({
        args: [{ model: 'command-r', message: 'Ping' }],
        genAIEndpoint: 'cohere.chat',
        result: {
          text: 'Pong',
          usage: { billed_units: { input_tokens: 30, output_tokens: 9 }, cached_tokens: 18 },
        },
        span,
      });

      expect(emit).toHaveBeenCalledWith(
        span,
        expect.objectContaining({
          [SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: 18,
        })
      );
    });

    it('sets nothing when the provider reports no cached tokens', async () => {
      await callSetter({
        text: 'Pong',
        usage: { billed_units: { input_tokens: 30, output_tokens: 9 } },
      });

      const attrKeys = (span.setAttribute as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS);
    });
  });
});
