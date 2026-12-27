import { readFileSync } from 'fs';
import { join } from 'path';
import {
  DEFAULT_MODELS_BY_PROVIDER,
  DEFAULT_PROVIDERS,
  getProviderApiKeyUrl,
  sanitizeProviderApiKeyUrl,
} from '@/lib/platform/providers/default-models';

describe('default-models', () => {
  it('exports a non-empty record of providers', () => {
    expect(typeof DEFAULT_MODELS_BY_PROVIDER).toBe('object');
    const providers = Object.keys(DEFAULT_MODELS_BY_PROVIDER);
    expect(providers.length).toBeGreaterThan(0);
  });

  it('includes the expected core providers', () => {
    const expectedProviders = [
      'openai', 'anthropic', 'google', 'mistral', 'groq',
      'perplexity', 'azure', 'cohere', 'together', 'fireworks',
      'deepseek', 'xai', 'huggingface', 'replicate', 'minimax', 'orcarouter', 'typesafe', 'atlascloud', 'runcrate', 'xindu',
    ];
    for (const provider of expectedProviders) {
      expect(DEFAULT_MODELS_BY_PROVIDER).toHaveProperty(provider);
    }
  });

  it('each provider has at least one model', () => {
    for (const [provider, models] of Object.entries(DEFAULT_MODELS_BY_PROVIDER)) {
      expect(models.length).toBeGreaterThan(0);
    }
  });

  it('each model has the required fields', () => {
    for (const [provider, models] of Object.entries(DEFAULT_MODELS_BY_PROVIDER)) {
      for (const model of models) {
        expect(model).toHaveProperty('id');
        expect(model).toHaveProperty('displayName');
        expect(model).toHaveProperty('contextWindow');
        expect(typeof model.contextWindow).toBe('number');
        expect(model).toHaveProperty('inputPricePerMToken');
        expect(typeof model.inputPricePerMToken).toBe('number');
        expect(model).toHaveProperty('outputPricePerMToken');
        expect(typeof model.outputPricePerMToken).toBe('number');
      }
    }
  });

  it('model IDs are non-empty strings', () => {
    for (const models of Object.values(DEFAULT_MODELS_BY_PROVIDER)) {
      for (const model of models) {
        expect(typeof model.id).toBe('string');
        expect(model.id.length).toBeGreaterThan(0);
      }
    }
  });

  it('seeds the MiniMax provider with its current models', () => {
    const minimaxProvider = DEFAULT_PROVIDERS.find((p) => p.providerId === 'minimax');
    expect(minimaxProvider).toEqual(
      expect.objectContaining({
        displayName: 'MiniMax',
        requiresVault: true,
      })
    );
    expect(minimaxProvider?.configSchema.temperature).toEqual(
      expect.objectContaining({ min: 0, max: 2, default: 1 })
    );
    expect(minimaxProvider?.configSchema.topP).toEqual(
      expect.objectContaining({ min: 0, max: 1, default: 0.95 })
    );

    const minimaxModels = DEFAULT_MODELS_BY_PROVIDER.minimax;
    expect(minimaxModels).toHaveLength(2);

    const m3 = minimaxModels.find((m) => m.id === 'MiniMax-M3');
    expect(m3).toMatchObject({
      contextWindow: 1000000,
      inputPricePerMToken: 0.3,
      outputPricePerMToken: 1.2,
      cacheReadPricePerMToken: 0.06,
    });
    expect(m3?.cacheCreationPricePerMToken).toBeUndefined();
    expect(m3?.capabilities).toEqual(
      expect.arrayContaining(['function-calling', 'vision', 'streaming', 'thinking'])
    );

    const m27 = minimaxModels.find((m) => m.id === 'MiniMax-M2.7');
    expect(m27).toMatchObject({
      contextWindow: 204800,
      inputPricePerMToken: 0.3,
      outputPricePerMToken: 1.2,
      cacheReadPricePerMToken: 0.06,
      cacheCreationPricePerMToken: 0.375,
    });
    expect(m27?.capabilities).toEqual(
      expect.arrayContaining(['function-calling', 'streaming', 'thinking'])
    );
    expect(m27?.capabilities).not.toContain('vision');
  });

  it('seeds OrcaRouter with documented provider-prefixed models', () => {
    const orcaProvider = DEFAULT_PROVIDERS.find((p) => p.providerId === 'orcarouter');
    expect(orcaProvider).toEqual(
      expect.objectContaining({
        displayName: 'OrcaRouter',
        requiresVault: true,
      })
    );

    const orcaModels = DEFAULT_MODELS_BY_PROVIDER.orcarouter;
    expect(orcaModels.map((m) => m.id)).toEqual([
      'orcarouter/auto',
      'openai/gpt-5.5',
      'anthropic/claude-opus-4.7',
      'google/gemini-2.5-flash',
    ]);

    expect(orcaModels.find((m) => m.id === 'openai/gpt-5.5')).toMatchObject({
      contextWindow: 400000,
      inputPricePerMToken: 5.0,
      outputPricePerMToken: 30.0,
      cacheReadPricePerMToken: 0.5,
    });
    expect(orcaModels.find((m) => m.id === 'anthropic/claude-opus-4.7')).toMatchObject({
      contextWindow: 1000000,
      inputPricePerMToken: 5.0,
      outputPricePerMToken: 25.0,
      cacheReadPricePerMToken: 0.5,
      cacheCreationPricePerMToken: 6.25,
    });
    expect(orcaModels.find((m) => m.id === 'google/gemini-2.5-flash')).toMatchObject({
      contextWindow: 1000000,
      inputPricePerMToken: 0.3,
      outputPricePerMToken: 2.5,
    });
  });

  it('seeds Runcrate with open-weight chat models', () => {
    const runcrateProvider = DEFAULT_PROVIDERS.find((p) => p.providerId === 'runcrate');
    expect(runcrateProvider).toEqual(
      expect.objectContaining({
        displayName: 'Runcrate',
        requiresVault: true,
      })
    );

    const runcrateModels = DEFAULT_MODELS_BY_PROVIDER.runcrate;
    expect(runcrateModels.map((m) => m.id)).toEqual([
      'openai/gpt-oss-120b',
      'deepseek-ai/DeepSeek-V3.2',
      'Qwen/Qwen3-235B-A22B-Instruct-2507',
      'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    ]);
    expect(runcrateModels.find((m) => m.id === 'openai/gpt-oss-120b')).toMatchObject({
      contextWindow: 131072,
      inputPricePerMToken: 0.03885,
      outputPricePerMToken: 0.1785,
    });
    for (const model of runcrateModels) {
      expect(model.capabilities).toContain('streaming');
    }
  });

  it('seeds TypeSafe Jev evaluation models', () => {
    const typesafeProvider = DEFAULT_PROVIDERS.find((p) => p.providerId === 'typesafe');
    expect(typesafeProvider).toEqual(
      expect.objectContaining({
        displayName: 'TypeSafe',
        requiresVault: true,
      })
    );

    const models = DEFAULT_MODELS_BY_PROVIDER.typesafe;
    expect(models.map((m) => m.id)).toEqual(['jev-latest', 'jev-1.13.0', 'jev-preview']);
    for (const model of models) {
      expect(model).toMatchObject({
        modelType: 'chat',
        contextWindow: 64000,
        inputPricePerMToken: 0.042,
        outputPricePerMToken: 0,
      });
    }
  });

  it('keeps TypeSafe prices in sync with the SDK assets/pricing.json (per 1K tokens)', () => {
    const pricing = JSON.parse(
      readFileSync(join(__dirname, '../../../../../../../assets/pricing.json'), 'utf8')
    ).chat as Record<string, { promptPrice: number; completionPrice: number }>;

    for (const model of DEFAULT_MODELS_BY_PROVIDER.typesafe) {
      const sdk = pricing[model.id];
      expect(sdk).toBeDefined();
      expect(sdk.promptPrice).toBeCloseTo(model.inputPricePerMToken / 1000, 10);
      expect(sdk.completionPrice).toBeCloseTo(model.outputPricePerMToken / 1000, 10);
    }
  });

  it('only uses model types the editor and pricing export understand', () => {
    // Anything else is silently dropped from the exported SDK pricing JSON.
    const exportable = new Set(['chat', 'embeddings', 'images', 'audio', 'videos']);
    for (const models of Object.values(DEFAULT_MODELS_BY_PROVIDER)) {
      for (const model of models) {
        expect(exportable.has(model.modelType || 'chat')).toBe(true);
      }
    }
  });

  it('seeds Atlas Cloud with vendor-prefixed models', () => {
    const provider = DEFAULT_PROVIDERS.find((p) => p.providerId === 'atlascloud');
    expect(provider).toEqual(
      expect.objectContaining({ displayName: 'Atlas Cloud', requiresVault: true })
    );
    expect(DEFAULT_MODELS_BY_PROVIDER.atlascloud.map((m) => m.id)).toEqual([
      'openai/gpt-4.1-mini',
      'anthropic/claude-sonnet-4.6',
      'deepseek-ai/deepseek-v3.2',
    ]);
    expect(
      DEFAULT_MODELS_BY_PROVIDER.atlascloud.find((m) => m.id === 'openai/gpt-4.1-mini')
    ).toMatchObject({ inputPricePerMToken: 0.4, outputPricePerMToken: 1.6 });
  });

  it('seeds Xindu with verified frontier chat models and pure homepage apiKeyUrl', () => {
    const provider = DEFAULT_PROVIDERS.find((p) => p.providerId === 'xindu');
    expect(provider).toEqual(
      expect.objectContaining({
        displayName: 'Xindu',
        requiresVault: true,
        apiKeyUrl: 'https://xindu.xyz',
      })
    );

    const xinduModels = DEFAULT_MODELS_BY_PROVIDER.xindu;
    expect(xinduModels.map((m) => m.id)).toEqual([
      'deepseek-v3.2',
      'gpt-5.4',
      'gpt-5.4-mini',
      'claude-sonnet-4-6',
      'claude-opus-4-6',
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]);
    for (const model of xinduModels) {
      expect(model.capabilities).toContain('streaming');
      expect(model.capabilities).toContain('function-calling');
    }
  });

  it('validates and resolves provider API key URLs safely', () => {
    expect(getProviderApiKeyUrl('xindu')).toBe('https://xindu.xyz');
    expect(getProviderApiKeyUrl('  XINDU ')).toBe('https://xindu.xyz');
    expect(getProviderApiKeyUrl('xindu', 'https://custom.example.com/keys')).toBe(
      'https://custom.example.com/keys'
    );
    expect(getProviderApiKeyUrl('xindu', 'javascript:alert(1)')).toBe('https://xindu.xyz');
    expect(getProviderApiKeyUrl('openai-compatible')).toBeNull();
    expect(getProviderApiKeyUrl('unknown-provider')).toBeNull();
    expect(getProviderApiKeyUrl(null)).toBeNull();

    expect(sanitizeProviderApiKeyUrl('https://xindu.xyz')).toBe('https://xindu.xyz');
    expect(sanitizeProviderApiKeyUrl('http://localhost:3000/keys')).toBe(
      'http://localhost:3000/keys'
    );
    expect(sanitizeProviderApiKeyUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeProviderApiKeyUrl('data:text/html,hi')).toBeNull();
    expect(sanitizeProviderApiKeyUrl('not a url')).toBeNull();
    expect(sanitizeProviderApiKeyUrl('   ')).toBeNull();
    expect(sanitizeProviderApiKeyUrl(undefined)).toBeNull();
  });
});
