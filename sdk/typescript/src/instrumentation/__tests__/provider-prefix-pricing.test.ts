/**
 * A provider prefix in front of a model id is dropped before the pricing
 * lookup. The remainder can itself contain a slash
 * ("together_ai/meta-llama/Llama-3.3-70B-Instruct-Turbo"), so only the first
 * segment may be removed, as the Python SDK does with `split("/", 1)[1]`.
 */

import OpenLitHelper from '../../helpers';

const PRICING = {
  chat: {
    'meta-llama/Llama-3.3-70B-Instruct-Turbo': { promptPrice: 0.00088, completionPrice: 0.00088 },
    'gpt-4o': { promptPrice: 0.0025, completionPrice: 0.01 },
  },
  embeddings: {
    'BAAI/bge-large-en-v1.5': 0.00002,
  },
};

describe('pricing lookup with a provider prefix', () => {
  it('keeps the rest of a slashed model id for chat pricing', () => {
    const cost = OpenLitHelper.getChatModelCost(
      'together_ai/meta-llama/Llama-3.3-70B-Instruct-Turbo',
      PRICING,
      1000,
      1000
    );
    expect(cost).toBeCloseTo(0.00176, 10);
  });

  it('still strips a single prefix for chat pricing', () => {
    expect(OpenLitHelper.getChatModelCost('openai/gpt-4o', PRICING, 1000, 1000)).toBeCloseTo(
      0.0125,
      10
    );
  });

  it('keeps the rest of a slashed model id for embedding pricing', () => {
    const cost = OpenLitHelper.getEmbedModelCost('together_ai/BAAI/bge-large-en-v1.5', PRICING, 1000);
    expect(cost).toBeCloseTo(0.00002, 10);
  });
});
