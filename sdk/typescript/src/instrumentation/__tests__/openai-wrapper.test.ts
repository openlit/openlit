import { Span, trace } from '@opentelemetry/api';
import OpenAIWrapper from '../openai/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import BaseWrapper from '../base-wrapper';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../../src/config');
jest.mock('../../../src/helpers');
jest.mock('../../../src/instrumentation/base-wrapper');

const mockTracer = trace.getTracer('test-tracer');

describe('OpenAIWrapper', () => {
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

  describe('_chatCompletion', () => {
    it('should call recordMetrics after span ends', async () => {
      const mockArgs = [{ messages: [{ role: 'user', content: 'test message' }] }];
      const mockResponse = {
        id: '123',
        model: 'gpt-3.5-turbo',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          {
            message: { content: 'response text', role: 'assistant' },
            finish_reason: 'stop',
          },
        ],
      };
      const mockGenAIEndpoint = 'openai.resources.chat.completions';
      jest
        .spyOn(OpenAIWrapper, '_chatCompletionCommonSetter')
        .mockImplementationOnce(async ({ genAIEndpoint, span }) => {
          span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TOP_P, 1);
          span.setAttribute(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 100);
          span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, 0.7);

          return {
            genAIEndpoint,
            model: 'gpt-3.5-turbo',
            user: 'test-user',
            cost: 0.5,
            aiSystem: 'openai',
          };
        });

      await OpenAIWrapper._chatCompletion({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        response: mockResponse,
        span,
      });

      expect(BaseWrapper.recordMetrics).toHaveBeenCalledWith(span, {
        genAIEndpoint: mockGenAIEndpoint,
        model: 'gpt-3.5-turbo',
        user: 'test-user',
        cost: 0.5,
        aiSystem: 'openai',
      });
    });
  });

  describe('_responsesGenerator', () => {
    it('copies id, status, and usage from an incomplete terminal event', async () => {
      const fakeStream = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'response.incomplete',
            response: {
              id: 'resp_123',
              model: 'gpt-4o',
              status: 'incomplete',
              usage: { input_tokens: 3, output_tokens: 4 },
            },
          };
        },
      };

      let captured: any;
      jest.spyOn(OpenAIWrapper, '_responsesCommonSetter').mockImplementationOnce(
        async ({ result }) => {
          captured = result;
          return {
            genAIEndpoint: 'openai.responses',
            model: 'gpt-4o',
            user: '',
            cost: 0,
            aiSystem: 'openai',
          };
        }
      );

      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _chunk of OpenAIWrapper._responsesGenerator({
        args: [{}],
        genAIEndpoint: 'openai.responses',
        response: fakeStream,
        span,
      })) {
        // drain
      }

      expect(captured.id).toBe('resp_123');
      expect(captured.model).toBe('gpt-4o');
      expect(captured.status).toBe('incomplete');
      expect(captured.usage.input_tokens).toBe(3);
      expect(captured.usage.output_tokens).toBe(4);
    });

    it('marks the span as errored on a failed terminal event', async () => {
      const fakeStream = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'response.failed',
            response: {
              id: 'resp_fail',
              model: 'gpt-4o',
              status: 'failed',
              error: { code: 'server_error', message: 'upstream failed' },
              usage: { input_tokens: 3, output_tokens: 0 },
            },
          };
        },
      };

      jest.spyOn(OpenAIWrapper, '_responsesCommonSetter').mockResolvedValueOnce({
        genAIEndpoint: 'openai.responses',
        model: 'gpt-4o',
        user: '',
        cost: 0,
        aiSystem: 'openai',
      });

      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _chunk of OpenAIWrapper._responsesGenerator({
        args: [{}],
        genAIEndpoint: 'openai.responses',
        response: fakeStream,
        span,
      })) {
        // drain
      }

      expect(OpenLitHelper.handleException).toHaveBeenCalledWith(
        span,
        expect.objectContaining({ message: 'upstream failed' })
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.ERROR_TYPE,
        'server_error'
      );
    });
  });

  describe('_chatCompletionCommonSetter', () => {
    it('should set span attributes and return metric parameters', async () => {
      const mockArgs = [
        {
          model: 'gpt-3.5-turbo',
          messages: [{ role: 'user', content: 'test message' }],
          max_tokens: 100,
          temperature: 0.7,
          top_p: 1,
          user: 'test-user',
          presence_penalty: 2,
          frequency_penalty: 3,
          seed: 3,
          stream: false,
          stop: ['STOP'],
        },
      ];

      const mockResult = {
        id: '123',
        model: 'gpt-3.5-turbo',
        usage: { 
          prompt_tokens: 10, 
          completion_tokens: 20, 
          total_tokens: 30,
          completion_tokens_details: { reasoning_tokens: 5 },
        },
        choices: [
          {
            message: { content: 'response text', role: 'assistant' },
            finish_reason: 'stop',
          },
        ],
        system_fingerprint: 'fp_test',
        service_tier: 'default',
      };
      const mockGenAIEndpoint = 'openai.resources.chat.completions';

      jest.restoreAllMocks();

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      const metricParams = await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        result: mockResult,
        span,
      });

      // Basic request parameters
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 1);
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
        2
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY,
        3
      );
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_SEED, 3);
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_IS_STREAM,
        false
      );
      
      // New attributes
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
        ['STOP']
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_MODEL,
        'gpt-3.5-turbo'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.OPENAI_RESPONSE_SYSTEM_FINGERPRINT,
        'fp_test'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.OPENAI_RESPONSE_SERVICE_TIER,
        'default'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS,
        5
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED,
        true
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
        5
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS,
        15
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        20
      );
      expect(metricParams).toEqual({
        genAIEndpoint: mockGenAIEndpoint,
        model: 'gpt-3.5-turbo',
        user: 'test-user',
        cost: 0.5,
        aiSystem: 'openai',
      });
    });

    it('should handle tool calls properly', async () => {
      const mockArgs = [
        {
          messages: [{ role: 'user', content: 'test message' }],
          tools: [{ type: 'function', function: { name: 'get_weather' } }],
        },
      ];

      const mockResult = {
        id: '123',
        model: 'gpt-3.5-turbo',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          {
            message: {
              content: null,
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call_123',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"location":"SF"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_NAME,
        'get_weather'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_CALL_ID,
        'call_123'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_ARGS,
        '{"location":"SF"}'
      );
    });

    it('should record max_completion_tokens as the max tokens request attribute', async () => {
      const mockArgs = [
        { model: 'o3-mini', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 256 },
      ];
      const mockResult = {
        id: '123',
        model: 'o3-mini',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      const maxTokensCalls = (span.setAttribute as jest.Mock).mock.calls.filter(
        (c: any[]) => c[0] === SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS
      );
      expect(maxTokensCalls).toEqual([[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 256]]);
    });

    it('should prefer max_tokens when both limits are present', async () => {
      const mockArgs = [
        { messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, max_completion_tokens: 256 },
      ];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      const maxTokensCalls = (span.setAttribute as jest.Mock).mock.calls.filter(
        (c: any[]) => c[0] === SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS
      );
      expect(maxTokensCalls).toEqual([[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 100]]);
    });

    it('should keep a zero max_tokens instead of falling back to max_completion_tokens', async () => {
      const mockArgs = [
        { messages: [{ role: 'user', content: 'hi' }], max_tokens: 0, max_completion_tokens: 256 },
      ];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      const maxTokensCalls = (span.setAttribute as jest.Mock).mock.calls.filter(
        (c: any[]) => c[0] === SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS
      );
      expect(maxTokensCalls).toEqual([[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 0]]);
    });

    it('should pass max_completion_tokens to the agent version hash', async () => {
      const mockArgs = [
        { messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 256 },
      ];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);
      const hashSpy = jest.spyOn(OpenLitHelper, 'computeAgentVersionHash');

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      expect(hashSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeConfig: expect.objectContaining({ max_tokens: 256 }),
        })
      );
    });

    it('should not set reasoning tokens when the usage detail is absent', async () => {
      const mockArgs = [{ messages: [{ role: 'user', content: 'hi' }] }];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      const attrKeys = (span.setAttribute as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS);
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED,
        false
      );
    });

    it('should record a reported zero without the legacy alias', async () => {
      const mockArgs = [{ messages: [{ role: 'user', content: 'hi' }] }];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
          completion_tokens_details: { reasoning_tokens: 0 },
        },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED,
        true
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
        0
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS,
        20
      );
      const attrKeys = (span.setAttribute as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS);
    });

    it.each([
      ['null', null],
      ['a numeric string', '5'],
    ])('should treat a reasoning_tokens of %s as unreported', async (_label, value) => {
      const mockArgs = [{ messages: [{ role: 'user', content: 'hi' }] }];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
          completion_tokens_details: { reasoning_tokens: value },
        },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      const attrKeys = (span.setAttribute as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS);
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS_REPORTED,
        false
      );
    });

    it('should clamp the derived completed tokens at zero when reasoning exceeds output', async () => {
      const mockArgs = [{ messages: [{ role: 'user', content: 'hi' }] }];
      const mockResult = {
        id: '123',
        model: 'gpt-4o',
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
          completion_tokens_details: { reasoning_tokens: 25 },
        },
        choices: [
          { message: { content: 'ok', role: 'assistant' }, finish_reason: 'stop' },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await OpenAIWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.chat.completions',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
        25
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_DERIVED_COMPLETED_OUTPUT_TOKENS,
        0
      );
    });
  });

  describe('_chatCompletionGenerator', () => {
    const runStream = async (chunks: any[]) => {
      async function* source() {
        for (const chunk of chunks) {
          yield chunk;
        }
      }
      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);
      const generator = OpenAIWrapper._chatCompletionGenerator({
        args: [{ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }],
        genAIEndpoint: 'openai.resources.chat.completions',
        response: source(),
        span,
      });
      for await (const _chunk of generator) {
        void _chunk;
      }
    };

    const contentChunk = {
      id: 'c1',
      created: 1,
      model: 'gpt-4o',
      choices: [{ delta: { content: 'ok' }, finish_reason: null }],
    };

    it('should not record reasoning tokens when no usage chunk arrives', async () => {
      await runStream([contentChunk]);

      const attrKeys = (span.setAttribute as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS);
    });

    it('should record reasoning tokens reported by the final usage chunk', async () => {
      await runStream([
        contentChunk,
        {
          id: 'c1',
          created: 1,
          model: 'gpt-4o',
          choices: [],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 20,
            total_tokens: 30,
            completion_tokens_details: { reasoning_tokens: 7 },
          },
        },
      ]);

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_TOKENS,
        7
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_REASONING_OUTPUT_TOKENS,
        7
      );
    });
  });

  describe('_responsesGenerator', () => {
    it('should keep usage and status when the stream ends on response.incomplete', async () => {
      const mockArgs = [{ model: 'gpt-4o', input: 'hi', stream: true }];
      const stream = (async function* () {
        yield { type: 'response.output_text.delta', delta: 'partial' };
        yield {
          type: 'response.incomplete',
          response: {
            id: 'r1',
            model: 'gpt-4o',
            status: 'incomplete',
            usage: { input_tokens: 9, output_tokens: 16 },
          },
        };
      })();

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      const generator = OpenAIWrapper._responsesGenerator({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.responses',
        response: stream,
        span,
      });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _chunk of generator) {
        // drain
      }

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_RESPONSE_ID, 'r1');
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        16
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        ['incomplete']
      );
    });

    it('should keep usage and status when the stream ends on response.failed', async () => {
      const mockArgs = [{ model: 'gpt-4o', input: 'hi', stream: true }];
      const stream = (async function* () {
        yield { type: 'response.output_text.delta', delta: 'partial' };
        yield {
          type: 'response.failed',
          response: {
            id: 'r1',
            model: 'gpt-4o',
            status: 'failed',
            usage: { input_tokens: 9, output_tokens: 16 },
          },
        };
      })();

      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      const generator = OpenAIWrapper._responsesGenerator({
        args: mockArgs,
        genAIEndpoint: 'openai.resources.responses',
        response: stream,
        span,
      });
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _chunk of generator) {
        // drain
      }

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_RESPONSE_ID, 'r1');
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        16
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        ['failed']
      );
    });
  });

  describe('null or missing usage handling', () => {
    it('handles null usage in _chatCompletionCommonSetter without throwing', async () => {
      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      jest.spyOn(OpenLitHelper, 'buildInputMessages').mockReturnValue('[]');
      jest.spyOn(OpenLitHelper, 'buildOutputMessages').mockReturnValue('[]');
      jest.spyOn(OpenLitHelper, 'buildToolDefinitions').mockReturnValue(undefined as any);
      jest.spyOn(OpenLitHelper, 'openaiTokens').mockReturnValue(0);

      const metricParams = await OpenAIWrapper._chatCompletionCommonSetter({
        args: [{ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }],
        genAIEndpoint: 'openai.resources.chat.completions',
        result: {
          id: 'chatcmpl-null-usage',
          model: 'gpt-4o',
          usage: null,
          choices: [
            {
              message: { role: 'assistant', content: 'hello' },
              finish_reason: 'stop',
            },
          ],
        },
        span,
      });

      expect(metricParams.model).toBe('gpt-4o');
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
        0
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        0
      );
    });

    it('handles null usage in _patchEmbedding without throwing', async () => {
      (OpenlitConfig as any).pricingInfo = {};
      jest.spyOn(OpenLitHelper, 'getEmbedModelCost').mockReturnValue(0);

      const originalCreate = jest.fn().mockResolvedValue({
        model: 'text-embedding-3-small',
        data: [{ embedding: [0.1, 0.2], index: 0 }],
        usage: null,
      });
      const wrapped = OpenAIWrapper._patchEmbedding(mockTracer)(originalCreate);
      const response = await wrapped({ model: 'text-embedding-3-small', input: 'hello' });

      expect(response.model).toBe('text-embedding-3-small');
      expect(OpenLitHelper.getEmbedModelCost).toHaveBeenCalledWith(
        'text-embedding-3-small',
        {},
        0
      );
    });

    it('handles missing usage in _patchFineTune without throwing', async () => {
      const originalCreate = jest.fn().mockResolvedValue({
        id: 'ftjob-123',
        status: 'validating_files',
        model: 'gpt-3.5-turbo',
      });
      const wrapped = OpenAIWrapper._patchFineTune(mockTracer)(originalCreate);
      const response = await wrapped({
        model: 'gpt-3.5-turbo',
        training_file: 'file-123',
      });

      expect(response.id).toBe('ftjob-123');
    });
  });

  describe('_responsesGenerator', () => {
    it('leaves reasoning usage unknown when the stream reports no details', async () => {
      const setter = jest
        .spyOn(OpenAIWrapper as any, '_responsesCommonSetter')
        .mockResolvedValue({});
      const response = (async function* () {
        yield {
          type: 'response.completed',
          response: {
            id: 'resp-1',
            model: 'o3-mini',
            status: 'completed',
            usage: { input_tokens: 1, output_tokens: 2 },
          },
        };
      })();

      const generator = (OpenAIWrapper as any)._responsesGenerator({
        args: [{ model: 'o3-mini', input: 'ping' }],
        genAIEndpoint: 'openai.responses',
        response,
        span,
      });
      for await (const _chunk of generator) {
        // drain the stream
      }

      const result = (setter.mock.calls[0][0] as any).result;
      expect(result.usage.output_tokens_details.reasoning_tokens).toBeUndefined();

      setter.mockRestore();
    });
  });
});
