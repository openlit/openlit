import { Span, trace } from '@opentelemetry/api';
import OllamaWrapper from '../ollama/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../../src/config');
jest.mock('../../../src/helpers');
jest.mock('../../../src/instrumentation/base-wrapper');

const mockTracer = trace.getTracer('test-tracer');

// Ollama's generation limit is options.num_predict; its Options type has no max_tokens.
describe('Ollama request max tokens', () => {
  let span: Span;

  beforeEach(() => {
    span = mockTracer.startSpan('test-span');
    span.setAttribute = jest.fn();
    jest.clearAllMocks();
    (OpenlitConfig as any).captureMessageContent = false;
    (OpenlitConfig as any).pricingInfo = {};
    (OpenlitConfig as any).disableEvents = true;
  });

  afterEach(() => {
    span.end();
  });

  const chatResult = { model: 'llama3.2', message: { role: 'assistant', content: 'Hi' }, done_reason: 'stop' };
  const generateResult = { model: 'llama3.2', response: 'Hi', done_reason: 'stop' };
  const hashedMaxTokens = (value: number) =>
    expect(OpenLitHelper.computeAgentVersionHash).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeConfig: expect.objectContaining({ max_tokens: value }) })
    );

  it('records options.num_predict of a chat request as gen_ai.request.max_tokens', async () => {
    await OllamaWrapper._chatCommonSetter({
      args: [{ model: 'llama3.2', messages: [{ role: 'user', content: 'Hi' }], options: { num_predict: 256 } }],
      genAIEndpoint: 'ollama.chat',
      result: chatResult,
      span,
    });

    expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 256);
    hashedMaxTokens(256);
  });

  it('records options.num_predict of a generate request as gen_ai.request.max_tokens', async () => {
    await OllamaWrapper._generateCommonSetter({
      args: [{ model: 'llama3.2', prompt: 'Hi', options: { num_predict: 128 } }],
      genAIEndpoint: 'ollama.generate',
      result: generateResult,
      span,
    });

    expect(span.setAttribute).toHaveBeenCalledWith(SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS, 128);
    hashedMaxTokens(128);
  });

  it('does not record num_predict -1, which means no limit', async () => {
    await OllamaWrapper._chatCommonSetter({
      args: [{ model: 'llama3.2', messages: [{ role: 'user', content: 'Hi' }], options: { num_predict: -1 } }],
      genAIEndpoint: 'ollama.chat',
      result: chatResult,
      span,
    });

    expect(span.setAttribute).not.toHaveBeenCalledWith(
      SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS,
      expect.anything()
    );
  });
});
