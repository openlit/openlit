import { Span, trace } from '@opentelemetry/api';
import OllamaWrapper from '../ollama/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import BaseWrapper from '../base-wrapper';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../../src/config');
jest.mock('../../../src/helpers');
jest.mock('../../../src/instrumentation/base-wrapper');

const mockTracer = trace.getTracer('test-tracer');

describe('OllamaWrapper cache-read usage', () => {
  let span: Span;

  beforeEach(() => {
    span = mockTracer.startSpan('test-span');
    span.setAttribute = jest.fn();
    span.addEvent = jest.fn();
    jest.clearAllMocks();
    (OpenlitConfig as any).pricingInfo = {};
  });

  afterEach(() => {
    span.end();
  });

  const runChat = async (result: Record<string, unknown>) =>
    OllamaWrapper._chatCommonSetter({
      args: [{ model: 'llama3.2', messages: [{ role: 'user', content: 'ping' }] }],
      genAIEndpoint: 'ollama.chat',
      result,
      span,
      ttft: 0,
      tbt: 0,
    });

  it('records a reported cache-read count on the span and inference event', async () => {
    await runChat({
      model: 'llama3.2',
      message: { role: 'assistant', content: 'hi' },
      done_reason: 'stop',
      prompt_eval_count: 1000,
      eval_count: 2,
      prompt_eval_cached_count: 990,
    });

    expect(span.setAttribute).toHaveBeenCalledWith(
      SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
      990
    );
    expect(OpenLitHelper.emitInferenceEvent).toHaveBeenCalledWith(
      span,
      expect.objectContaining({
        [SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: 990,
      })
    );
  });

  it('leaves the cache-read attribute unset when the response omits it', async () => {
    await runChat({
      model: 'llama3.2',
      message: { role: 'assistant', content: 'hi' },
      done_reason: 'stop',
      prompt_eval_count: 1000,
      eval_count: 2,
    });

    expect(span.setAttribute).not.toHaveBeenCalledWith(
      SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS,
      expect.anything()
    );
    expect(OpenLitHelper.emitInferenceEvent).toHaveBeenCalledWith(
      span,
      expect.not.objectContaining({
        [SemanticConvention.GEN_AI_USAGE_CACHE_READ_INPUT_TOKENS]: expect.anything(),
      })
    );
  });
});
