/**
 * Ollama names the output limit `options.num_predict`; it must be recorded as
 * the requested max tokens.
 */

import { Span } from '@opentelemetry/api';
import OllamaWrapper from '../ollama/wrapper';
import OpenlitConfig from '../../config';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../config');
jest.mock('../base-wrapper');

describe.each([
  ['chat', '_chatCommonSetter', { messages: [{ role: 'user', content: 'hi' }] }],
  ['generate', '_generateCommonSetter', { prompt: 'hi' }],
])('Ollama %s max tokens', (_name, setter, input) => {
  beforeEach(() => {
    (OpenlitConfig as any).pricingInfo = {};
    (OpenlitConfig as any).captureMessageContent = false;
    (OpenlitConfig as any).disableEvents = true;
  });

  it.each([
    [{ num_predict: 100 }, 100],
    [{ max_tokens: 50 }, 50],
  ])('records %j as the requested max tokens', async (options, expected) => {
    const attributes: Record<string, unknown> = {};
    const span = {
      setAttribute: (key: string, value: unknown) => {
        attributes[key] = value;
      },
    } as unknown as Span;

    await (OllamaWrapper as any)[setter]({
      args: [{ model: 'llama3.2', options, ...input }],
      genAIEndpoint: `ollama.${_name}`,
      result: { model: 'llama3.2', message: { role: 'assistant', content: 'ok' }, response: 'ok' },
      span,
    });

    expect(attributes[SemanticConvention.GEN_AI_REQUEST_MAX_TOKENS]).toBe(expected);
  });
});
