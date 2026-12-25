import { Span, trace } from '@opentelemetry/api';
import AnthropicWrapper from '../anthropic/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import BaseWrapper from '../base-wrapper';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../../src/config');
jest.mock('../../../src/helpers');
jest.mock('../../../src/instrumentation/base-wrapper');

const mockTracer = trace.getTracer('test-tracer');

describe('AnthropicWrapper', () => {
  let span: Span;

  beforeEach(() => {
    span = mockTracer.startSpan('test-span');
    span.setAttribute = jest.fn();
    jest.clearAllMocks();
  });

  afterEach(() => {
    span.end();
  });

  describe('_messageCreate', () => {
    it('should call recordMetrics after span ends', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [{ role: 'user', content: 'test' }] }];
      const mockResponse = {
        id: 'msg_123',
        model: 'claude-3-5-sonnet-latest',
        content: [{ type: 'text', text: 'Hello' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 20 },
      };

      jest.spyOn(BaseWrapper, 'recordMetrics').mockImplementation(() => {});

      jest.spyOn(AnthropicWrapper, '_messageCreateCommonSetter').mockImplementationOnce(async ({ genAIEndpoint, span }) => {
        span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_ID, 'msg_123');
        span.setAttribute(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 100);
        span.setAttribute(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, 0.7);
        span.setAttribute(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 10);
        span.setAttribute(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 20);
        span.setAttribute(SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON, ['stop']);

        return {
          genAIEndpoint,
          model: 'claude-3-5-sonnet-latest',
          user: undefined,
          cost: 0.5,
          aiSystem: 'anthropic',
        };
      });

      await AnthropicWrapper._messageCreate({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        response: mockResponse,
        span,
      });

      expect(BaseWrapper.recordMetrics).toHaveBeenCalledWith(span, {
        model: 'claude-3-5-sonnet-latest',
        user: undefined,
        cost: 0.5,
        aiSystem: 'anthropic',
        genAIEndpoint: 'anthropic.resources.messages',
      });
    });

    it('should re-throw errors from commonSetter', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [] }];
      const mockResponse = {};

      jest.spyOn(BaseWrapper, 'recordMetrics').mockImplementation(() => {});
      jest.spyOn(AnthropicWrapper, '_messageCreateCommonSetter').mockRejectedValueOnce(new Error('test error'));

      await expect(
        AnthropicWrapper._messageCreate({
          args: mockArgs,
          genAIEndpoint: 'anthropic.resources.messages',
          response: mockResponse,
          span,
        })
      ).rejects.toThrow('test error');
    });
  });

  describe('_messageCreateCommonSetter', () => {
    it('should set span attributes and return metric parameters', async () => {
      const mockArgs = [{
        model: 'claude-3-5-sonnet-latest',
        messages: [{ role: 'user', content: 'test message' }],
        max_tokens: 100,
        temperature: 0.7,
      }];
      const mockResult = {
        id: 'msg_123',
        usage: { input_tokens: 10, output_tokens: 20 },
        model: 'claude-3-5-sonnet-20241022',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Hello' }],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);

      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      const metricParams = await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_RESPONSE_ID, 'msg_123');
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 100);
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_TEMPERATURE, 0.7);
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS, 10);
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS, 20);
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        ['stop']
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_MODEL,
        'claude-3-5-sonnet-20241022'
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        'text'
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_IS_STREAM, false);

      expect(setAttributeSpy).not.toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_TOTAL_TOKENS,
        expect.anything()
      );

      expect(metricParams).toEqual({
        genAIEndpoint: 'anthropic.resources.messages',
        model: 'claude-3-5-sonnet-latest',
        user: undefined,
        cost: 0.5,
        aiSystem: 'anthropic',
      });
    });

    it('should map Anthropic finish reasons to OTel standard', async () => {
      const makeResult = (stop_reason: string) => ({
        id: 'msg_1',
        usage: { input_tokens: 5, output_tokens: 5 },
        model: 'claude-3-5-sonnet-latest',
        stop_reason,
        content: [{ type: 'text', text: 'hi' }],
      });

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);

      const testCases = [
        { anthropic: 'end_turn', otel: 'stop' },
        { anthropic: 'max_tokens', otel: 'length' },
        { anthropic: 'stop_sequence', otel: 'stop' },
        { anthropic: 'tool_use', otel: 'tool_call' },
      ];

      for (const { anthropic, otel } of testCases) {
        jest.clearAllMocks();
        span.setAttribute = jest.fn();

        await AnthropicWrapper._messageCreateCommonSetter({
          args: [{ model: 'claude-3-5-sonnet-latest', messages: [] }],
          genAIEndpoint: 'anthropic.resources.messages',
          result: makeResult(anthropic),
          span,
        });

        expect(span.setAttribute).toHaveBeenCalledWith(
          SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
          [otel]
        );
      }
    });

    it('should not set max_tokens when not provided', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [], temperature: 1 }];
      const mockResult = {
        id: 'msg_1',
        usage: { input_tokens: 5, output_tokens: 5 },
        model: 'claude-3-5-sonnet-latest',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'hi' }],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(setAttributeSpy).not.toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
        expect.anything()
      );
    });

    it('should not set seed when not provided', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [] }];
      const mockResult = {
        id: 'msg_1',
        usage: { input_tokens: 5, output_tokens: 5 },
        model: 'claude-3-5-sonnet-latest',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'hi' }],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(setAttributeSpy).not.toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_REQUEST_SEED,
        expect.anything()
      );
    });

    it('should emit inference event when events are enabled', async () => {
      const mockArgs = [{
        model: 'claude-3-5-sonnet-latest',
        messages: [{ role: 'user', content: 'hello' }],
      }];
      const mockResult = {
        id: 'msg_123',
        usage: { input_tokens: 10, output_tokens: 20 },
        model: 'claude-3-5-sonnet-latest',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Hi there' }],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = false;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0.5);
      const emitSpy = jest.spyOn(OpenLitHelper, 'emitInferenceEvent').mockImplementation(() => {});

      await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(emitSpy).toHaveBeenCalledWith(span, expect.objectContaining({
        [SemanticConvention.GEN_AI_OPERATION]: SemanticConvention.GEN_AI_OPERATION_TYPE_CHAT,
        [SemanticConvention.GEN_AI_REQUEST_MODEL]: 'claude-3-5-sonnet-latest',
        [SemanticConvention.GEN_AI_RESPONSE_MODEL]: 'claude-3-5-sonnet-latest',
        [SemanticConvention.SERVER_ADDRESS]: 'api.anthropic.com',
        [SemanticConvention.SERVER_PORT]: 443,
        [SemanticConvention.GEN_AI_RESPONSE_ID]: 'msg_123',
        [SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON]: ['stop'],
        [SemanticConvention.GEN_AI_OUTPUT_TYPE]: 'text',
        [SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]: 10,
        [SemanticConvention.GEN_AI_USAGE_OUTPUT_TOKENS]: 20,
      }));
    });

    it('should set tool call attributes when tool_use blocks are present', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [] }];
      const mockResult = {
        id: 'msg_1',
        usage: { input_tokens: 10, output_tokens: 20 },
        model: 'claude-3-5-sonnet-latest',
        stop_reason: 'tool_use',
        content: [
          { type: 'text', text: '' },
          { type: 'tool_use', id: 'toolu_123', name: 'get_weather', input: { location: 'Paris' } },
        ],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_OUTPUT_TYPE,
        'json'
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_NAME,
        'get_weather'
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_CALL_ID,
        'toolu_123'
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_RESPONSE_FINISH_REASON,
        ['tool_call']
      );
    });

    it('should set cache token attributes when present', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [] }];
      const mockResult = {
        id: 'msg_1',
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 3,
        },
        model: 'claude-3-5-sonnet-latest',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'cached response' }],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = true;
      jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_CREATION_INPUT_TOKENS,
        5
      );
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
        3
      );
    });

    it('should include cache tokens in input token usage but not in the cost input', async () => {
      const mockArgs = [{ model: 'claude-3-5-sonnet-latest', messages: [] }];
      const mockResult = {
        id: 'msg_1',
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_creation_input_tokens: 5,
          cache_read_input_tokens: 3,
        },
        model: 'claude-3-5-sonnet-latest',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'cached response' }],
      };

      (OpenlitConfig as any).pricingInfo = {};
      (OpenlitConfig as any).disableEvents = false;
      const costSpy = jest.spyOn(OpenLitHelper, 'getChatModelCost').mockReturnValue(0);
      const eventSpy = jest.spyOn(OpenLitHelper, 'emitInferenceEvent').mockImplementation(() => {});
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      await AnthropicWrapper._messageCreateCommonSetter({
        args: mockArgs,
        genAIEndpoint: 'anthropic.resources.messages',
        result: mockResult,
        span,
      });

      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS,
        18
      );
      expect(eventSpy).toHaveBeenCalledWith(
        span,
        expect.objectContaining({ [SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]: 18 })
      );
      expect(costSpy).toHaveBeenCalledWith('claude-3-5-sonnet-latest', {}, 10, 20, 3, 5);
    });
  });

  describe('_messageCreateGenerator', () => {
    it('reports the message_delta output token total rather than adding it to message_start', async () => {
      // Anthropic sends a small initial count on message_start and the
      // cumulative total for the whole message on message_delta, so adding the
      // two reports start + total and inflates the derived cost.
      const chunks = [
        { type: 'message_start', message: { id: 'msg_1', model: 'claude-3-5-sonnet-latest', usage: { input_tokens: 10, output_tokens: 3 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 25 } },
        { type: 'message_stop' },
      ];

      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });
      jest.spyOn(BaseWrapper, 'recordMetrics').mockImplementation(() => {});

      const generator = AnthropicWrapper._messageCreateGenerator({
        args: [{ model: 'claude-3-5-sonnet-latest', messages: [{ role: 'user', content: 'hi' }] }],
        genAIEndpoint: 'anthropic.resources.messages',
        response: (async function* () {
          for (const chunk of chunks) yield chunk;
        })(),
        span,
      });
      for await (const _chunk of generator) {
        // drain
      }

      expect(captured.usage.output_tokens).toBe(25);
      expect(captured.usage.input_tokens).toBe(10);
    });

    it('keeps a reported zero output total rather than falling back to message_start', async () => {
      // A zero from message_delta is the authoritative total, not a missing
      // value, so it must not leave the message_start count in place.
      const chunks = [
        { type: 'message_start', message: { id: 'msg_2', model: 'claude-3-5-sonnet-latest', usage: { input_tokens: 7, output_tokens: 4 } } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } },
        { type: 'message_stop' },
      ];

      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });
      jest.spyOn(BaseWrapper, 'recordMetrics').mockImplementation(() => {});

      const generator = AnthropicWrapper._messageCreateGenerator({
        args: [{ model: 'claude-3-5-sonnet-latest', messages: [{ role: 'user', content: 'hi' }] }],
        genAIEndpoint: 'anthropic.resources.messages',
        response: (async function* () {
          for (const chunk of chunks) yield chunk;
        })(),
        span,
      });
      for await (const _chunk of generator) {
        // drain
      }

      expect(captured.usage.output_tokens).toBe(0);
    });

    const streamToolChunks = (blocks: Array<{ index: number; id: string; name: string; parts: string[] }>) => {
      const chunks: any[] = [
        { type: 'message_start', message: { id: 'msg_t', model: 'claude-3-5-sonnet-latest', usage: { input_tokens: 5, output_tokens: 1 } } },
      ];
      for (const b of blocks) {
        chunks.push({ type: 'content_block_start', index: b.index, content_block: { type: 'tool_use', id: b.id, name: b.name } });
        for (const part of b.parts) {
          chunks.push({ type: 'content_block_delta', index: b.index, delta: { type: 'input_json_delta', partial_json: part } });
        }
        chunks.push({ type: 'content_block_stop', index: b.index });
      }
      chunks.push({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } });
      chunks.push({ type: 'message_stop' });
      return chunks;
    };

    afterEach(() => {
      jest.restoreAllMocks();
    });

    const drainToolStream = async (chunks: any[]) => {
      jest.spyOn(BaseWrapper, 'recordMetrics').mockImplementation(() => {});
      const generator = AnthropicWrapper._messageCreateGenerator({
        args: [{ model: 'claude-3-5-sonnet-latest', messages: [{ role: 'user', content: 'hi' }] }],
        genAIEndpoint: 'anthropic.resources.messages',
        response: (async function* () {
          for (const chunk of chunks) yield chunk;
        })(),
        span,
      });
      const seen: any[] = [];
      for await (const chunk of generator) {
        seen.push(chunk);
      }
      return seen;
    };

    it('keeps every tool_use block from a streamed message', async () => {
      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });

      const seen = await drainToolStream(
        streamToolChunks([
          { index: 1, id: 'a', name: 'get_weather', parts: ['{"city":', '"Paris"}'] },
          { index: 2, id: 'b', name: 'get_time', parts: ['{"tz":"UTC"}'] },
        ])
      );

      expect(seen).toHaveLength(10);
      const toolBlocks = captured.content.filter((b: any) => b.type === 'tool_use');
      expect(toolBlocks).toEqual([
        { type: 'tool_use', id: 'a', name: 'get_weather', input: { city: 'Paris' } },
        { type: 'tool_use', id: 'b', name: 'get_time', input: { tz: 'UTC' } },
      ]);
    });

    it('keeps a streamed text block apart from the tool_use blocks that follow it', async () => {
      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });
      const toolChunks = streamToolChunks([
        { index: 1, id: 'a', name: 'get_weather', parts: ['{"city":"Paris"}'] },
        { index: 2, id: 'b', name: 'get_time', parts: ['{"tz":"UTC"}'] },
      ]);
      const textChunks = [
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking.' } },
        { type: 'content_block_stop', index: 0 },
      ];

      await drainToolStream([toolChunks[0], ...textChunks, ...toolChunks.slice(1)]);

      expect(captured.content.filter((b: any) => b.type === 'tool_use')).toEqual([
        { type: 'tool_use', id: 'a', name: 'get_weather', input: { city: 'Paris' } },
        { type: 'tool_use', id: 'b', name: 'get_time', input: { tz: 'UTC' } },
      ]);
      expect(captured.content.filter((b: any) => b.type === 'text')).toEqual([
        { type: 'text', text: 'Checking.' },
      ]);
    });

    it('records text and tool_use blocks in stream order', async () => {
      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });
      const toolChunks = streamToolChunks([
        { index: 0, id: 'a', name: 'get_weather', parts: ['{"city":"Paris"}'] },
      ]);
      const textChunks = [
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Done.' } },
        { type: 'content_block_stop', index: 1 },
      ];

      await drainToolStream([toolChunks[0], ...toolChunks.slice(1, -2), ...textChunks, ...toolChunks.slice(-2)]);

      expect(captured.content).toEqual([
        { type: 'tool_use', id: 'a', name: 'get_weather', input: { city: 'Paris' } },
        { type: 'text', text: 'Done.' },
      ]);
    });

    it('does not export streamed tool arguments when message content capture is off', async () => {
      (OpenlitConfig as any).captureMessageContent = false;
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      await drainToolStream(
        streamToolChunks([{ index: 0, id: 'a', name: 'get_weather', parts: ['{"city":"Paris"}'] }])
      );

      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_TOOL_NAME, 'get_weather');
      expect(setAttributeSpy).not.toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_ARGS,
        expect.anything()
      );
    });

    it('sets joined tool call attributes for several streamed tool_use blocks', async () => {
      (OpenlitConfig as any).captureMessageContent = true;
      const setAttributeSpy = jest.spyOn(span, 'setAttribute');

      const seen = await drainToolStream(
        streamToolChunks([
          { index: 1, id: 'a', name: 'get_weather', parts: ['{"city":"Paris"}'] },
          { index: 2, id: 'b', name: 'get_time', parts: ['{"tz":"UTC"}'] },
        ])
      );

      expect(seen).toHaveLength(9);
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_TOOL_CALL_ID, 'a, b');
      expect(setAttributeSpy).toHaveBeenCalledWith(SemanticConvention.GEN_AI_TOOL_NAME, 'get_weather, get_time');
      expect(setAttributeSpy).toHaveBeenCalledWith(
        SemanticConvention.GEN_AI_TOOL_ARGS,
        '{"city":"Paris"}, {"tz":"UTC"}'
      );
    });

    it('keeps a single streamed tool_use block', async () => {
      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });

      const seen = await drainToolStream(
        streamToolChunks([{ index: 0, id: 'solo', name: 'get_weather', parts: ['{"city":', '"Rome"}'] }])
      );

      expect(seen).toHaveLength(7);
      expect(captured.content).toEqual([
        { type: 'tool_use', id: 'solo', name: 'get_weather', input: { city: 'Rome' } },
      ]);
    });

    it('yields an empty input for a tool_use block that streamed no input deltas', async () => {
      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });

      const seen = await drainToolStream(
        streamToolChunks([{ index: 0, id: 'n', name: 'noargs', parts: [] }])
      );

      expect(seen).toHaveLength(5);
      expect(captured.content).toEqual([{ type: 'tool_use', id: 'n', name: 'noargs', input: {} }]);
    });

    it('yields an empty input when the streamed tool_use JSON is truncated', async () => {
      let captured: any;
      jest
        .spyOn(AnthropicWrapper, '_messageCreateCommonSetter')
        .mockImplementation(async ({ result }: any) => {
          captured = result;
          return undefined as any;
        });

      const seen = await drainToolStream(
        streamToolChunks([{ index: 0, id: 'a', name: 'fa', parts: ['{"x":'] }])
      );

      expect(seen).toHaveLength(6);
      expect(captured.content).toEqual([{ type: 'tool_use', id: 'a', name: 'fa', input: {} }]);
    });
  });
});
