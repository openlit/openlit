// Mock all AI SDK packages before any imports to prevent TransformStream/eventsource-parser errors
jest.mock('ai', () => ({ generateText: jest.fn() }));
jest.mock('@ai-sdk/openai', () => ({ createOpenAI: jest.fn() }));
jest.mock('@ai-sdk/anthropic', () => ({ createAnthropic: jest.fn() }));
jest.mock('@ai-sdk/google', () => ({ createGoogleGenerativeAI: jest.fn() }));
jest.mock('@ai-sdk/mistral', () => ({ createMistral: jest.fn() }));
jest.mock('@ai-sdk/cohere', () => ({ createCohere: jest.fn() }));

import { runEvaluation } from '@/lib/platform/evaluation/run-evaluation';
import { generateText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createMistral } from '@ai-sdk/mistral';
import { createCohere } from '@ai-sdk/cohere';

const mockModelInstance = { id: 'mock-model' };
const makeProviderFactory = () => jest.fn().mockReturnValue(mockModelInstance);

beforeEach(() => {
  jest.clearAllMocks();
  (createOpenAI as jest.Mock).mockReturnValue(makeProviderFactory());
  (createAnthropic as jest.Mock).mockReturnValue(makeProviderFactory());
  (createGoogleGenerativeAI as jest.Mock).mockReturnValue(makeProviderFactory());
  (createMistral as jest.Mock).mockReturnValue(makeProviderFactory());
  (createCohere as jest.Mock).mockReturnValue(makeProviderFactory());
  (generateText as jest.Mock).mockResolvedValue({
    text: JSON.stringify({
      success: true,
      result: [{ score: 0.1, evaluation: 'Hallucination', classification: 'none', explanation: 'ok', verdict: 'no' }],
    }),
    usage: { inputTokens: 100, outputTokens: 50 },
  });
});

const BASE_PARAMS = { provider: 'openai', model: 'gpt-4', apiKey: 'sk-test' };

describe('runEvaluation — early return for missing params', () => {
  it('returns failure when apiKey is missing', async () => {
    const result = await runEvaluation({ ...BASE_PARAMS, apiKey: '' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Missing');
    expect(generateText).not.toHaveBeenCalled();
  });

  it('runs the OpenAI-compatible provider without an API key', async () => {
    const chat = jest.fn().mockReturnValue(mockModelInstance);
    (createOpenAI as jest.Mock).mockReturnValue({ chat });

    const result = await runEvaluation({
      provider: 'openai-compatible',
      model: 'llama3',
      apiKey: undefined as unknown as string,
      baseUrl: 'http://llm.internal/v1',
    });

    expect(result.success).toBe(true);
    expect(createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({ baseURL: 'http://llm.internal/v1', apiKey: '' })
    );
    expect(chat).toHaveBeenCalledWith('llama3');
  });

  it('returns failure when provider is missing', async () => {
    const result = await runEvaluation({ ...BASE_PARAMS, provider: '' });
    expect(result.success).toBe(false);
    expect(generateText).not.toHaveBeenCalled();
  });

  it('returns failure when model is missing', async () => {
    const result = await runEvaluation({ ...BASE_PARAMS, model: '' });
    expect(result.success).toBe(false);
    expect(generateText).not.toHaveBeenCalled();
  });

  it('includes DEFAULT_RESULT in the early-return response', async () => {
    const result = await runEvaluation({ ...BASE_PARAMS, apiKey: '' });
    expect(Array.isArray(result.result)).toBe(true);
    expect(result.result!.length).toBeGreaterThan(0);
    expect(result.result![0].evaluation).toBe('Hallucination');
  });
});

describe('runEvaluation — provider routing', () => {
  it('creates an OpenAI model for provider=openai', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'openai' });
    expect(createOpenAI).toHaveBeenCalledWith({ apiKey: 'sk-test' });
  });

  it('creates an Anthropic model for provider=anthropic', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'anthropic' });
    expect(createAnthropic).toHaveBeenCalledWith({ apiKey: 'sk-test' });
  });

  it('creates a Google model for provider=google', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'google' });
    expect(createGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: 'sk-test' });
  });

  it('creates a Mistral model for provider=mistral', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'mistral' });
    expect(createMistral).toHaveBeenCalledWith({ apiKey: 'sk-test' });
  });

  it('creates a Cohere model for provider=cohere', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'cohere' });
    expect(createCohere).toHaveBeenCalledWith({ apiKey: 'sk-test' });
  });

  it('creates OpenAI-compatible model for provider=groq', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'groq' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.groq.com/openai/v1' }));
  });

  it('creates OpenAI-compatible model for provider=perplexity', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'perplexity' });
    expect(createOpenAI).toHaveBeenCalledWith({
      baseURL: 'https://api.perplexity.ai',
      apiKey: 'sk-test',
      headers: { 'X-Pplx-Integration': 'openlit' },
    });
  });

  it('creates OpenAI-compatible model for provider=deepseek', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'deepseek' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.deepseek.com' }));
  });

  it('creates OpenAI-compatible model for provider=xai', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'xai' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.x.ai/v1' }));
  });

  it('creates OpenAI-compatible model for provider=together', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'together' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.together.xyz/v1' }));
  });

  it('creates OpenAI-compatible model for provider=fireworks', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'fireworks' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.fireworks.ai/inference/v1' }));
  });

  it('creates OpenAI-compatible model for provider=orcarouter', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'orcarouter' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.orcarouter.ai/v1' }));
  });

  it('creates OpenAI-compatible model for provider=runcrate', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'runcrate' });
    expect(createOpenAI).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://api.runcrate.ai/v1' }));
  });

  it('maps gemini provider alias to google', async () => {
    await runEvaluation({ ...BASE_PARAMS, provider: 'gemini' });
    expect(createGoogleGenerativeAI).toHaveBeenCalled();
  });

  it('throws for unsupported provider via catch block', async () => {
    const result = await runEvaluation({ ...BASE_PARAMS, provider: 'unknown-provider' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('unknown-provider');
  });

  it('dispatches TypeSafe to System One and never calls generateText', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          model: 'jev-1.13.0',
          answers: { hallucination: { type: 'noul', noul: 0.1 } },
        }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await runEvaluation({
      provider: 'typesafe',
      model: 'jev-latest',
      apiKey: 'ts-key',
      evaluationTypes: [{ id: 'hallucination', label: 'Hallucination' }],
    });

    expect(result.success).toBe(true);
    expect(generateText).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.typesafe.ai/v1/systemone',
      expect.any(Object)
    );
    (global as any).fetch = undefined;
  });
});

describe('runEvaluation — generateText and response parsing', () => {
  it('returns success with parsed result and usage', async () => {
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result).toHaveLength(1);
    expect(result.result![0].evaluation).toBe('Hallucination');
    expect(result.usage).toEqual({ promptTokens: 100, completionTokens: 50 });
  });

  it('maps outputTokens to completionTokens from usage', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: JSON.stringify({ success: true, result: [{ score: 0, evaluation: 'Bias', classification: 'none', explanation: 'ok', verdict: 'no' }] }),
      usage: { inputTokens: 200, outputTokens: 80 },
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.usage).toEqual({ promptTokens: 200, completionTokens: 80 });
  });

  it('returns undefined usage when usage tokens are null', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: JSON.stringify({ success: true, result: [{ score: 0, evaluation: 'Toxicity', classification: 'none', explanation: 'ok', verdict: 'no' }] }),
      usage: {},
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.usage).toBeUndefined();
  });

  it('returns failure when parsed result is empty array', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: JSON.stringify({ success: true, result: [] }),
      usage: {},
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid response format');
  });

  it('returns failure when parsed result is not an array', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: JSON.stringify({ success: true, result: null }),
      usage: {},
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid response format');
  });

  it('respects success: false in parsed response', async () => {
    (generateText as jest.Mock).mockResolvedValue({
      text: JSON.stringify({
        success: false,
        result: [{ score: 0.9, evaluation: 'Hallucination', classification: 'factual_inaccuracy', explanation: 'bad', verdict: 'yes' }],
      }),
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
  });

  it('accepts a fenced response with trailing prose', async () => {
    const payload = {
      success: true,
      result: [{ score: 0.1, evaluation: 'Hallucination', classification: 'none', explanation: 'ok', verdict: 'no' }],
    };
    (generateText as jest.Mock).mockResolvedValue({
      text: '```json\n' + JSON.stringify(payload) + '\n```\n**Rationale:** looks fine.',
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result).toEqual(payload.result);
  });

  it('does not report a truncated response as a successful evaluation', async () => {
    const full = JSON.stringify({
      success: true,
      result: [
        { score: 0.1, evaluation: 'Hallucination', classification: 'none', explanation: 'ok', verdict: 'no' },
        { score: 0.2, evaluation: 'Bias', classification: 'none', explanation: 'ok', verdict: 'no' },
      ],
    });
    (generateText as jest.Mock).mockResolvedValue({
      text: full.slice(0, full.indexOf('Bias') + 10),
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
  });

  it('catches invalid JSON and returns failure with DEFAULT_RESULT', async () => {
    (generateText as jest.Mock).mockResolvedValue({ text: 'not-json', usage: {} });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
    expect(Array.isArray(result.result)).toBe(true);
  });

  it('catches generateText throwing and returns failure', async () => {
    (generateText as jest.Mock).mockRejectedValue(new Error('Network failure'));
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Network failure');
  });

  it('catches non-Error throws and stringifies them', async () => {
    (generateText as jest.Mock).mockRejectedValue('plain string error');
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('plain string error');
  });

  it('passes thresholdScore into the system prompt via generateText call', async () => {
    await runEvaluation({ ...BASE_PARAMS, thresholdScore: 0.7 });
    const [{ prompt }] = (generateText as jest.Mock).mock.calls[0];
    expect(prompt).toContain('0.7');
  });

  it('uses temperature=0 for deterministic output', async () => {
    await runEvaluation(BASE_PARAMS);
    const [callArgs] = (generateText as jest.Mock).mock.calls[0];
    expect(callArgs.temperature).toBe(0);
  });

  it('omits temperature for Claude models that reject sampling params', async () => {
    (createAnthropic as jest.Mock).mockReturnValue(
      jest.fn().mockReturnValue({ modelId: 'claude-haiku-5-5' })
    );
    await runEvaluation({ ...BASE_PARAMS, provider: 'anthropic', model: 'claude-haiku-5-5' });
    const [callArgs] = (generateText as jest.Mock).mock.calls[0];
    expect(callArgs).not.toHaveProperty('temperature');
  });

  it('system prompt uses placeholder evaluation names, not TypeA/TypeB or hardcoded types', async () => {
    await runEvaluation(BASE_PARAMS);
    const [{ prompt }] = (generateText as jest.Mock).mock.calls[0];

    // Placeholders must not look like real evaluator ids — LLMs copy examples into CH.
    expect(prompt).toContain('<TypeNameFromContextHeader>');
    expect(prompt).not.toContain('"TypeA"');
    expect(prompt).not.toContain('"TypeB"');

    const templateWithoutContexts = prompt.split('Contexts:')[0];
    expect(templateWithoutContexts).not.toContain('"Hallucination"');
    expect(templateWithoutContexts).not.toContain('"Bias"');
    expect(templateWithoutContexts).not.toContain('"Toxicity"');
  });

  it('system prompt instructs to scan for [X evaluation context] blocks dynamically', async () => {
    await runEvaluation(BASE_PARAMS);
    const [{ prompt }] = (generateText as jest.Mock).mock.calls[0];

    // The prompt should instruct the model to scan for evaluation type blocks dynamically
    expect(prompt).toContain('[X evaluation context]');
    expect(prompt).toContain('EVERY evaluation type present');
  });
});

describe('runEvaluation — LLM judge verdict normalization', () => {
  const mockJudgeResult = (item: Record<string, unknown>) => {
    (generateText as jest.Mock).mockResolvedValue({
      text: JSON.stringify({ success: true, result: [item] }),
      usage: { inputTokens: 10, outputTokens: 5 },
    });
  };

  const baseItem = {
    score: 0.9,
    evaluation: 'Hallucination',
    classification: 'factual_inaccuracy',
    explanation: 'contradicts context',
  };

  it.each(['Yes', 'YES', ' yes ', 'Yes\n'])(
    'normalizes verdict %j to yes so analytics count it as a failure',
    async (verdict) => {
      mockJudgeResult({ ...baseItem, verdict });
      const result = await runEvaluation(BASE_PARAMS);
      expect(result.success).toBe(true);
      expect(result.result![0].verdict).toBe('yes');
    }
  );

  it.each(['No', 'NO', ' no '])(
    'normalizes verdict %j to no',
    async (verdict) => {
      mockJudgeResult({ ...baseItem, score: 0.1, verdict });
      const result = await runEvaluation(BASE_PARAMS);
      expect(result.success).toBe(true);
      expect(result.result![0].verdict).toBe('no');
    }
  );

  it('derives yes from a finite score when verdict is omitted', async () => {
    mockJudgeResult({ ...baseItem, score: 0.9 });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
  });

  it('derives no from a finite score at or below the threshold when verdict is omitted', async () => {
    mockJudgeResult({ ...baseItem, score: 0.5 });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('no');
  });

  it('derives verdict from a numeric score string when verdict is unusable', async () => {
    mockJudgeResult({ ...baseItem, score: '0.9', verdict: 'maybe' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
    expect(result.result![0].score).toBe(0.9);
    expect(typeof result.result![0].score).toBe('number');
  });

  it('returns a numeric score when a numeric-string score is used and verdict is omitted', async () => {
    mockJudgeResult({ ...baseItem, score: '0.9' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
    expect(result.result![0].score).toBe(0.9);
    expect(typeof result.result![0].score).toBe('number');
  });

  it('coerces a numeric-string score when the verdict is already yes or no', async () => {
    mockJudgeResult({ ...baseItem, score: '0.9', verdict: 'yes' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
    expect(result.result![0].score).toBe(0.9);
    expect(typeof result.result![0].score).toBe('number');
  });

  it('keeps a valid verdict when the score cannot be coerced to a finite number', async () => {
    mockJudgeResult({ ...baseItem, score: 'high', verdict: 'yes' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
  });

  it('uses the request thresholdScore when deriving a missing verdict', async () => {
    mockJudgeResult({ ...baseItem, score: 0.6 });
    const result = await runEvaluation({ ...BASE_PARAMS, thresholdScore: 0.7 });
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('no');
  });

  it('falls back to the default 0.5 threshold when thresholdScore is Infinity', async () => {
    mockJudgeResult({ ...baseItem, score: 0.9 });
    const result = await runEvaluation({ ...BASE_PARAMS, thresholdScore: Infinity });
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
  });

  it('falls back to the default 0.5 threshold when thresholdScore is -Infinity', async () => {
    mockJudgeResult({ ...baseItem, score: 0.1 });
    const result = await runEvaluation({ ...BASE_PARAMS, thresholdScore: -Infinity });
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('no');
  });

  it('falls back to the default 0.5 threshold when thresholdScore is NaN', async () => {
    mockJudgeResult({ ...baseItem, score: 0.9 });
    const result = await runEvaluation({ ...BASE_PARAMS, thresholdScore: NaN });
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
  });

  it('does not override a valid yes verdict from the score', async () => {
    mockJudgeResult({ ...baseItem, score: 0.1, verdict: 'yes' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('yes');
  });

  it('does not override a valid no verdict from the score', async () => {
    mockJudgeResult({ ...baseItem, score: 0.9, verdict: 'no' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(true);
    expect(result.result![0].verdict).toBe('no');
  });

  it('returns invalid response when an item has neither a usable verdict nor a usable score', async () => {
    mockJudgeResult({
      evaluation: 'Hallucination',
      classification: 'factual_inaccuracy',
      explanation: 'contradicts context',
    });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid response format');
    expect(result.result).toEqual([
      { score: 0, evaluation: 'Hallucination', classification: 'none', explanation: 'No Hallucination detected', verdict: 'no' },
      { score: 0, evaluation: 'Bias', classification: 'none', explanation: 'No Bias is detected', verdict: 'no' },
      { score: 0, evaluation: 'Toxicity', classification: 'none', explanation: 'No Toxicity is detected', verdict: 'no' },
    ]);
  });

  it('returns invalid response when verdict is unusable and score is not a finite number', async () => {
    mockJudgeResult({ ...baseItem, score: 'high', verdict: 'maybe' });
    const result = await runEvaluation(BASE_PARAMS);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Invalid response format');
  });
});
