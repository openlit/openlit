import { Span, trace } from '@opentelemetry/api';
import MistralWrapper from '../mistral/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import BaseWrapper from '../base-wrapper';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../../src/config');
jest.mock('../../../src/helpers');
jest.mock('../../../src/instrumentation/base-wrapper');

const mockTracer = trace.getTracer('test-tracer');

describe('MistralWrapper', () => {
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
        model: 'mistral-small-latest',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          {
            message: { content: 'response text', role: 'assistant' },
            finish_reason: 'stop',
          },
        ],
      };
      const mockGenAIEndpoint = 'mistral.chat.completions';
      jest
        .spyOn(MistralWrapper, '_chatCompletionCommonSetter')
        .mockImplementationOnce(async ({ genAIEndpoint, span }) => {
          span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TOP_P, 1);
          span.setAttribute(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 100);
          span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, 0.7);

          return {
            genAIEndpoint,
            model: 'mistral-small-latest',
            user: 'test-user',
            cost: 0.5,
            aiSystem: SemanticConvention.GEN_AI_SYSTEM_MISTRAL,
          };
        });

      await MistralWrapper._chatCompletion({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        response: mockResponse,
        span,
      });

      expect(BaseWrapper.recordMetrics).toHaveBeenCalledWith(span, {
        genAIEndpoint: mockGenAIEndpoint,
        model: 'mistral-small-latest',
        user: 'test-user',
        cost: 0.5,
        aiSystem: SemanticConvention.GEN_AI_SYSTEM_MISTRAL,
      });
    });
  });

  describe('_chatCompletionCommonSetter', () => {
    it('should set span attributes and return metric parameters', async () => {
      const mockArgs = [
        {
          model: 'mistral-small-latest',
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
        model: 'mistral-small-latest',
        usage: {
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
        },
        choices: [
          {
            message: { content: 'response text', role: 'assistant' },
            finish_reason: 'stop',
          },
        ],
      };
      const mockGenAIEndpoint = 'mistral.chat.completions';

      jest.restoreAllMocks();

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      const metricParams = await MistralWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: mockGenAIEndpoint,
        result: mockResult,
        span,
      });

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
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES,
        ['STOP']
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_MODEL,
        'mistral-small-latest'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
        10
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        20
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        ['stop']
      );

      expect(metricParams).toEqual({
        genAIEndpoint: mockGenAIEndpoint,
        model: 'mistral-small-latest',
        user: 'test-user',
        cost: 0.5,
        aiSystem: SemanticConvention.GEN_AI_SYSTEM_MISTRAL,
      });
    });

    it('should NOT set sentinel values for optional request params', async () => {
      const mockArgs = [
        {
          model: 'mistral-small-latest',
          messages: [{ role: 'user', content: 'test' }],
          stream: false,
        },
      ];

      const mockResult = {
        id: '456',
        model: 'mistral-small-latest',
        usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
        choices: [
          {
            message: { content: 'test response', role: 'assistant' },
            finish_reason: 'stop',
          },
        ],
      };

      jest.restoreAllMocks();

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

      await MistralWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'mistral.chat.completions',
        result: mockResult,
        span,
      });

      const setAttrCalls = (span.setAttribute as jest.Mock).mock.calls;
      const attrKeys = setAttrCalls.map((c: any[]) => c[0]);

      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_SEED);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_STOP_SEQUENCES);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_REQUEST_CHOICE_COUNT);
    });

    describe('camelCase request parameters', () => {
      const run = async (params: Record<string, unknown>, setup?: () => void) => {
        jest.restoreAllMocks();
        setup?.();
        (OpenlitConfig as any).pricingInfo = {};
        (OpenlitConfig as any).captureMessageContent = false;
        (OpenlitConfig as any).disableEvents = true;
        jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

        await MistralWrapper._chatCompletionCommonSetter({
          args: [
            {
              model: 'mistral-small-latest',
              messages: [{ role: 'user', content: 'test' }],
              ...params,
            },
          ],
          genAIEndpoint: 'mistral.chat.completions',
          result: {
            id: 'camel',
            model: 'mistral-small-latest',
            usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
            choices: [{ message: { content: 'ok', role: 'assistant' }, finishReason: 'stop' }],
          },
          span,
        });
      };

      it('should read the SDK camelCase fields', async () => {
        await run({
          maxTokens: 50,
          topP: 0.2,
          randomSeed: 7,
          presencePenalty: 0.5,
          frequencyPenalty: 0.25,
        });

        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 50);
        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0.2);
        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_SEED, 7);
        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_PRESENCE_PENALTY, 0.5);
        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_FREQUENCY_PENALTY, 0.25);
      });

      it('should hash the resolved camelCase values into the agent version', async () => {
        let stamp!: jest.SpyInstance;
        await run({ topP: 0.2, maxTokens: 50 }, () => {
          stamp = jest.spyOn(MistralWrapper, '_stampAgentVersion');
        });

        expect(stamp).toHaveBeenCalledWith(
          span,
          expect.objectContaining({ top_p: 0.2, max_tokens: 50 })
        );
      });

      it('should record a topP of 0 as 0', async () => {
        await run({ topP: 0 });

        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0);
      });

      it('should record the default top_p of 1 when it is absent', async () => {
        await run({});

        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 1);
      });

      it('should hash the default top_p of 1 when it is absent', async () => {
        let stamp!: jest.SpyInstance;
        await run({}, () => {
          stamp = jest.spyOn(MistralWrapper, '_stampAgentVersion');
        });

        expect(stamp).toHaveBeenCalledWith(span, expect.objectContaining({ top_p: 1 }));
      });

      it('should record the values sent even if the options object is mutated mid-call', async () => {
        jest.restoreAllMocks();
        (OpenlitConfig as any).pricingInfo = {};
        (OpenlitConfig as any).captureMessageContent = false;
        (OpenlitConfig as any).disableEvents = true;
        jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
        const options: Record<string, unknown> = {
          model: 'mistral-small-latest',
          messages: [{ role: 'user', content: 'test' }],
          topP: 0.2,
          maxTokens: 50,
        };
        const original = jest.fn(async (opts: Record<string, unknown>) => {
          opts.topP = 0.9;
          opts.maxTokens = 10;
          return {
            id: 'mutated',
            model: 'mistral-small-latest',
            usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
            choices: [{ message: { content: 'ok', role: 'assistant' }, finishReason: 'stop' }],
          };
        });
        const tracer = { startSpan: jest.fn().mockReturnValue(span) } as any;

        await MistralWrapper._patchChatCompletionCreate(tracer)(original)(options);

        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0.2);
        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 50);
        expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0.9);
        expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 10);
      });

      it('should record the values sent even if the options object is mutated mid-stream', async () => {
        jest.restoreAllMocks();
        (OpenlitConfig as any).pricingInfo = {};
        (OpenlitConfig as any).captureMessageContent = false;
        (OpenlitConfig as any).disableEvents = true;
        jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
        jest
          .spyOn(OpenLitHelper, 'createStreamProxy')
          .mockImplementation(async (_stream: any, generator: any) => generator);
        const options: Record<string, unknown> = {
          model: 'mistral-small-latest',
          messages: [{ role: 'user', content: 'test' }],
          stream: true,
          topP: 0.2,
          maxTokens: 50,
        };
        const original = jest.fn(async (opts: Record<string, unknown>) =>
          (async function* () {
            opts.topP = 0.9;
            opts.maxTokens = 10;
            yield { data: { id: 'stream', model: 'mistral-small-latest', choices: [{ delta: { content: 'ok' }, finishReason: 'stop' }] } };
          })()
        );
        const tracer = { startSpan: jest.fn().mockReturnValue(span) } as any;

        const stream = await MistralWrapper._patchChatCompletionCreate(tracer)(original)(options);
        for await (const _chunk of stream) {
          void _chunk;
        }

        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0.2);
        expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 50);
        expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TOP_P, 0.9);
        expect(span.setAttribute).not.toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 10);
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
        model: 'mistral-small-latest',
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
      (OpenlitConfig as any).captureMessageContent = true;
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await MistralWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'mistral.chat.completions',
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

    it('should omit tool calls returned in camelCase by the Mistral SDK when content capture is off', async () => {
      const mockArgs = [
        {
          messages: [{ role: 'user', content: 'test message' }],
          tools: [{ type: 'function', function: { name: 'get_weather' } }],
        },
      ];

      const mockResult = {
        id: '123',
        model: 'mistral-small-latest',
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        choices: [
          {
            message: {
              content: '',
              role: 'assistant',
              toolCalls: [
                {
                  id: 'call_456',
                  type: 'function',
                  function: { name: 'get_weather', arguments: { location: 'SF' } },
                },
              ],
            },
            finishReason: 'tool_calls',
          },
        ],
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).captureMessageContent = false;
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await MistralWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'mistral.chat.completions',
        result: mockResult,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_NAME,
        'get_weather'
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_CALL_ID,
        'call_456'
      );
      expect(span.setAttribute).not.toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_ARGS,
        expect.anything()
      );
    });

    it('should pass camelCase tool calls to buildOutputMessages when content capture is on', async () => {
      const mockResult = {
        id: '123',
        model: 'mistral-small-latest',
        usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        choices: [
          {
            message: {
              content: '',
              role: 'assistant',
              toolCalls: [
                {
                  id: 'call_456',
                  type: 'function',
                  function: { name: 'get_weather', arguments: { location: 'SF' } },
                },
              ],
            },
            finishReason: 'tool_calls',
          },
        ],
      };

      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).captureMessageContent = true;
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      const buildOutput = jest.spyOn(OpenLitHelper, 'buildOutputMessages').mockReturnValue('[]');

      await MistralWrapper._chatCompletionCommonSetter({
        args: [{ messages: [{ role: 'user', content: 'test message' }] }],
        genAIEndpoint: 'mistral.chat.completions',
        result: mockResult,
        span,
      });

      expect(buildOutput).toHaveBeenCalledWith(
        '',
        'tool_calls',
        expect.arrayContaining([expect.objectContaining({ id: 'call_456' })])
      );
    });

    it('should emit inference event when events not disabled', async () => {
      const mockArgs = [
        {
          model: 'mistral-small-latest',
          messages: [{ role: 'user', content: 'test message' }],
          stream: false,
        },
      ];

      const mockResult = {
        id: '789',
        model: 'mistral-small-latest',
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        choices: [
          {
            message: { content: 'response text', role: 'assistant' },
            finish_reason: 'stop',
          },
        ],
      };

      jest.restoreAllMocks();

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).captureMessageContent = false;
      (OpenlitConfig as any).disableEvents = false;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      jest.spyOn(OpenLitHelper, 'emitInferenceEvent').mockImplementation(() => {});

      await MistralWrapper._chatCompletionCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'mistral.chat.completions',
        result: mockResult,
        span,
      });

      expect(OpenLitHelper.emitInferenceEvent).toHaveBeenCalledWith(
        span,
        expect.objectContaining({
          [SemanticConvention.GEN_AI_OPERATION]: SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
          [SemanticConvention.GEN_AI_REQUEST_MODEL]: 'mistral-small-latest',
          [SemanticConvention.GEN_AI_RESPONSE_MODEL]: 'mistral-small-latest',
          [SemanticConvention.SERVER_ADDRESS]: 'api.mistral.ai',
          [SemanticConvention.SERVER_PORT]: 443,
          [SemanticConvention.GEN_AI_RESPONSE_ID]: '789',
          [SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]: 10,
          [SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS]: 20,
        })
      );
    });
  });

  describe('_chatCompletionGenerator usage', () => {
    const drive = async (events: any[], messages: any[]) => {
      async function* source() {
        for (const e of events) {
          yield e;
        }
      }
      const gen = MistralWrapper._chatCompletionGenerator({
        args: [{ model: 'mistral-small-latest', messages, stream: true }],
        genAIEndpoint: 'mistral.chat.completions',
        response: source(),
        span,
      });
      let step = await gen.next();
      while (!step.done) {
        step = await gen.next();
      }
    };

    beforeEach(() => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).captureMessageContent = false;
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
    });

    it('should use the usage reported on the final streamed event', async () => {
      (OpenLitHelper.openaiTokens as jest.Mock).mockReturnValue(999);
      await drive(
        [
          {
            data: {
              id: 'cmpl-1',
              model: 'mistral-small-latest',
              choices: [{ index: 0, delta: { content: 'Hello' } }],
            },
          },
          {
            data: {
              id: 'cmpl-1',
              model: 'mistral-small-latest',
              choices: [{ index: 0, delta: { content: ' world' }, finishReason: 'stop' }],
              usage: { promptTokens: 12, completionTokens: 34, totalTokens: 46 },
            },
          },
        ],
        [{ role: 'user', content: 'hi' }]
      );

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 12);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 34);
    });

    it('should keep reported usage when a later chunk carries no usage', async () => {
      (OpenLitHelper.openaiTokens as jest.Mock).mockReturnValue(999);
      await drive(
        [
          {
            data: {
              id: 'cmpl-3',
              model: 'mistral-small-latest',
              choices: [{ index: 0, delta: { content: 'Hello' } }],
              usage: { promptTokens: 7, completionTokens: 8, totalTokens: 15 },
            },
          },
          {
            data: {
              id: 'cmpl-3',
              model: 'mistral-small-latest',
              choices: [{ index: 0, delta: { content: ' world' }, finishReason: 'stop' }],
            },
          },
        ],
        [{ role: 'user', content: 'hi' }]
      );

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 7);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 8);
    });

    it('should read snake_case usage fields', async () => {
      (OpenLitHelper.openaiTokens as jest.Mock).mockReturnValue(999);
      await drive(
        [
          {
            data: {
              id: 'cmpl-4',
              model: 'mistral-small-latest',
              choices: [{ index: 0, delta: { content: 'Hello' }, finishReason: 'stop' }],
              usage: { prompt_tokens: 3, completion_tokens: 4 },
            },
          },
        ],
        [{ role: 'user', content: 'hi' }]
      );

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 3);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 4);
    });

    it('should fall back to the token estimate when no usage is streamed', async () => {
      (OpenLitHelper.openaiTokens as jest.Mock).mockImplementation((text: string) => text.length);

      await drive(
        [
          {
            data: {
              id: 'cmpl-2',
              model: 'mistral-small-latest',
              choices: [{ index: 0, delta: { content: 'Hello' }, finishReason: 'stop' }],
            },
          },
        ],
        [{ role: 'user', content: 'hi' }]
      );

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 2);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 5);
    });

    it('should record observed usage when the consumer stops early', async () => {
      (OpenLitHelper.openaiTokens as jest.Mock).mockReturnValue(999);

      async function* source() {
        yield {
          data: {
            id: 'cmpl-early',
            model: 'mistral-small-latest',
            choices: [{ index: 0, delta: { content: 'Hello' } }],
            usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
          },
        };
        yield {
          data: {
            id: 'cmpl-early',
            model: 'mistral-small-latest',
            choices: [
              { index: 0, delta: { content: ' world' }, finishReason: 'stop' },
            ],
          },
        };
      }

      const gen = MistralWrapper._chatCompletionGenerator({
        args: [
          {
            model: 'mistral-small-latest',
            messages: [{ role: 'user', content: 'hi' }],
            stream: true,
          },
        ],
        genAIEndpoint: 'mistral.chat.completions',
        response: source(),
        span,
      });

      await gen.next();
      await gen.return(undefined);

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
        5
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS,
        6
      );
    });
  });

  describe('Cross-Language Trace Comparison', () => {
    it('should use mistral_ai as provider name (matching Python SDK)', () => {
      expect(MistralWrapper.aiSystem).toBe('mistral_ai');
      expect(MistralWrapper.aiSystem).toBe(SemanticConvention.GEN_AI_SYSTEM_MISTRAL);
    });

    it('should set same attributes as Python SDK for chat completion', async () => {
      const mockArgs = [
        {
          messages: [{ role: 'user', content: 'What is Mistral AI?' }],
          model: 'mistral-small-latest',
          max_tokens: 50,
          temperature: 0.7,
          stream: false,
        },
      ];

      const mockResponse = {
        id: 'mistral-test-id',
        created: Date.now(),
        model: 'mistral-small-latest',
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'Mistral AI is...' },
          },
        ],
        usage: {
          prompt_tokens: 8,
          completion_tokens: 15,
          total_tokens: 23,
        },
      };

      jest.restoreAllMocks();

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).captureMessageContent = true;
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.001);
      jest.spyOn(OpenLitHelper, 'buildInputMessages').mockReturnValue('[]');
      jest.spyOn(OpenLitHelper, 'buildOutputMessages').mockReturnValue('[]');

      await MistralWrapper._chatCompletion({
        args: mockArgs,
        genAIEndpoint: 'mistral.chat.completions',
        response: mockResponse,
        span,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 8);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 15);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_RESPONSE_MODEL, 'mistral-small-latest');
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON, ['stop']);

      const setAttrCalls = (span.setAttribute as jest.Mock).mock.calls;
      const attrKeys = setAttrCalls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_TOTAL_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_CLIENT_TOKEN_USAGE);
    });

    it('should set embedding attributes matching Python SDK', async () => {
      const mockArgs = [
        {
          model: 'mistral-embed',
          input: 'Test embedding text',
        },
      ];

      const mockResponse = {
        model: 'mistral-embed',
        data: [{ embedding: [0.1, 0.2, 0.3] }],
        usage: {
          prompt_tokens: 3,
          total_tokens: 3,
        },
      };

      jest.restoreAllMocks();

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).captureMessageContent = true;
      jest.spyOn(OpenLitHelper, 'getEmbedModelCost').mockReturnValue(0.0001);

      const mockTracer: any = {
        startSpan: jest.fn().mockReturnValue(span),
      };

      const patchMethod = MistralWrapper._patchEmbedding(mockTracer);
      const wrappedMethod = patchMethod(async () => mockResponse);

      await wrappedMethod.call({}, ...mockArgs);

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 3);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_IS_STREAM, false);
      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_ENCODING_FORMATS, ['float']);

      const setAttrCalls = (span.setAttribute as jest.Mock).mock.calls;
      const attrKeys = setAttrCalls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_SERVER_TTFT);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_SERVER_TBT);
    });
  });

  describe('cache token usage', () => {
    async function callSetter(usage: any) {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      (OpenlitConfig as any).captureMessageContent = false;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      await MistralWrapper._chatCompletionCommonSetter({
        args: [{ model: 'mistral-small-latest', messages: [{ role: 'user', content: 'Ping' }] }],
        genAIEndpoint: 'mistral.chat.completions',
        result: {
          id: 'cmpl-1',
          model: 'mistral-small-latest',
          choices: [{ message: { role: 'assistant', content: 'Pong' }, finishReason: 'stop' }],
          usage,
        },
        span,
      });
    }

    it('reports cached prompt tokens from prompt_tokens_details (matches Python)', async () => {
      await callSetter({
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
        prompt_tokens_details: { cached_tokens: 25 },
      });

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 40);
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        25
      );
    });

    it('prefers input_tokens_details and reports cache_creation_input_tokens', async () => {
      await callSetter({
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
        input_tokens_details: { cached_tokens: 12 },
        cache_creation_input_tokens: 8,
      });

      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        12
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
        8
      );
    });

    it('passes cache read and creation tokens to the cost calculation', async () => {
      await callSetter({
        prompt_tokens: 40,
        completion_tokens: 10,
        total_tokens: 50,
        input_tokens_details: { cached_tokens: 12 },
        cache_creation_input_tokens: 8,
      });

      expect(OpenLitHelper.getChatModelCost).toHaveBeenCalledWith(
        'mistral-small-latest',
        expect.anything(),
        40,
        10,
        12,
        8,
        true
      );
    });

    it('adds cache tokens to the inference event', async () => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = false;
      (OpenlitConfig as any).captureMessageContent = false;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      jest.spyOn(OpenLitHelper, 'emitInferenceEvent').mockImplementation(() => {});

      await MistralWrapper._chatCompletionCommonSetter({
        args: [{ model: 'mistral-small-latest', messages: [{ role: 'user', content: 'Ping' }] }],
        genAIEndpoint: 'mistral.chat.completions',
        result: {
          id: 'cmpl-1',
          model: 'mistral-small-latest',
          choices: [{ message: { role: 'assistant', content: 'Pong' }, finishReason: 'stop' }],
          usage: {
            prompt_tokens: 40,
            completion_tokens: 10,
            total_tokens: 50,
            input_tokens_details: { cached_tokens: 12 },
            cache_creation_input_tokens: 8,
          },
        },
        span,
      });

      expect(OpenLitHelper.emitInferenceEvent).toHaveBeenCalledWith(
        span,
        expect.objectContaining({
          [SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: 12,
          [SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS]: 8,
        })
      );
    });

    it('keeps cache tokens reported on the final streamed usage chunk', async () => {
      jest.restoreAllMocks();
      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      (OpenlitConfig as any).captureMessageContent = false;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

      async function* source() {
        yield {
          data: {
            id: 'cmpl-s',
            model: 'mistral-small-latest',
            choices: [{ index: 0, delta: { content: 'Pong' }, finishReason: 'stop' }],
            usage: {
              promptTokens: 40,
              completionTokens: 10,
              totalTokens: 50,
              promptTokensDetails: { cachedTokens: 25 },
              cacheCreationInputTokens: 5,
            },
          },
        };
      }
      const gen = MistralWrapper._chatCompletionGenerator({
        args: [{ model: 'mistral-small-latest', messages: [{ role: 'user', content: 'Ping' }], stream: true }],
        genAIEndpoint: 'mistral.chat.completions',
        response: source(),
        span,
      });
      for await (const _chunk of gen) {
        void _chunk;
      }

      expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 40);
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        25
      );
      expect(span.setAttribute).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
        5
      );
      expect(OpenLitHelper.getChatModelCost).toHaveBeenCalledWith(
        'mistral-small-latest',
        expect.anything(),
        40,
        10,
        25,
        5,
        true
      );
    });

    it('sets nothing when the provider reports no cache usage', async () => {
      await callSetter({ prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 });

      const attrKeys = (span.setAttribute as jest.Mock).mock.calls.map((c: any[]) => c[0]);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS);
      expect(attrKeys).not.toContain(SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS);
    });
  });
});
