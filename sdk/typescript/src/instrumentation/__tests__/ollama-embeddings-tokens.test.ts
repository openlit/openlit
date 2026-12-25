/**
 * Ollama's `embed()` endpoint returns `prompt_eval_count` in the response.
 * `_patchEmbeddings` should prefer that count for `gen_ai.usage.input_tokens`
 * and cost calculation, falling back to token estimation when absent (e.g.
 * legacy `embeddings()`).
 */

import { Span, Tracer } from '@opentelemetry/api';
import OllamaWrapper from '../ollama/wrapper';
import OpenlitConfig from '../../config';
import OpenLitHelper from '../../helpers';
import SemanticConvention from '../../semantic-convention';

jest.mock('../../config');
jest.mock('../base-wrapper');

describe('Ollama _patchEmbeddings input token usage', () => {
  let attributes: Record<string, unknown>;
  let tracer: Tracer;

  beforeEach(() => {
    attributes = {};
    const span = {
      setAttribute: (key: string, value: unknown) => {
        attributes[key] = value;
      },
      end: jest.fn(),
    } as unknown as Span;

    tracer = {
      startSpan: jest.fn(() => span),
    } as unknown as Tracer;

    (OpenlitConfig as any).pricingInfo = {};
    (OpenlitConfig as any).captureMessageContent = false;
  });

  it('uses response.prompt_eval_count when present on embed() responses', async () => {
    const costSpy = jest.spyOn(OpenLitHelper, 'getEmbedModelCost').mockReturnValue(0.0042);
    const original = jest.fn(async () => ({
      model: 'nomic-embed-text',
      embeddings: [[0.1, 0.2, 0.3]],
      prompt_eval_count: 42,
    }));

    const wrapped = OllamaWrapper._patchEmbeddings(tracer)(original);
    await wrapped({ model: 'nomic-embed-text', input: 'hi' });

    expect(attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]).toBe(42);
    expect(costSpy).toHaveBeenCalledWith('nomic-embed-text', {}, 42);
    costSpy.mockRestore();
  });

  it('preserves prompt_eval_count of 0 instead of falling back to estimation', async () => {
    const original = jest.fn(async () => ({
      model: 'nomic-embed-text',
      embeddings: [[0.1, 0.2]],
      prompt_eval_count: 0,
    }));

    const wrapped = OllamaWrapper._patchEmbeddings(tracer)(original);
    await wrapped({ model: 'nomic-embed-text', input: 'some non-empty input' });

    expect(attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]).toBe(0);
  });

  it('falls back to generalTokens when prompt_eval_count is absent (legacy embeddings())', async () => {
    const prompt = 'hello world from legacy embeddings';
    const expected = OpenLitHelper.generalTokens(prompt);
    const original = jest.fn(async () => ({
      embedding: [0.1, 0.2, 0.3],
    }));

    const wrapped = OllamaWrapper._patchEmbeddings(tracer)(original);
    await wrapped({ model: 'nomic-embed-text', prompt });

    expect(attributes[SemanticConvention.GEN_AI_USAGE_INPUT_TOKENS]).toBe(expected);
  });
});
