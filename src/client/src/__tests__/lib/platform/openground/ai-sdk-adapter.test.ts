jest.mock('ai', () => ({ generateText: jest.fn() }));
jest.mock('@ai-sdk/openai', () => ({ createOpenAI: jest.fn() }));
jest.mock('@ai-sdk/anthropic', () => ({ createAnthropic: jest.fn() }));
jest.mock('@ai-sdk/google', () => ({ createGoogleGenerativeAI: jest.fn() }));
jest.mock('@ai-sdk/mistral', () => ({ createMistral: jest.fn() }));
jest.mock('@ai-sdk/cohere', () => ({ createCohere: jest.fn() }));

import { generateText } from 'ai';
import { createOpenAI } from '@ai-sdk/openai';
import { AISdkAdapter } from '@/lib/platform/openground/ai-sdk-adapter';

it('attributes Perplexity requests to OpenLIT', async () => {
  const model = {};
  (createOpenAI as jest.Mock).mockReturnValue(() => model);
  (generateText as jest.Mock).mockResolvedValue({
    text: 'response',
    usage: { inputTokens: 1, outputTokens: 1 },
    finishReason: 'stop',
  });

  await AISdkAdapter.generateCompletion({
    provider: 'perplexity',
    model: 'sonar',
    apiKey: 'key',
  });

  expect(createOpenAI).toHaveBeenCalledWith({
    baseURL: 'https://api.perplexity.ai',
    apiKey: 'key',
    headers: { 'X-Pplx-Integration': 'openlit' },
  });
});

it('routes Atlas Cloud requests to its OpenAI-compatible endpoint', async () => {
  (createOpenAI as jest.Mock).mockReturnValue(() => ({}));
  (generateText as jest.Mock).mockResolvedValue({
    text: 'response',
    usage: { inputTokens: 1, outputTokens: 2 },
    finishReason: 'stop',
  });

  const result = await AISdkAdapter.generateCompletion({
    provider: 'atlascloud',
    model: 'openai/gpt-4.1-mini',
    apiKey: 'key',
  });

  expect(createOpenAI).toHaveBeenCalledWith({
    baseURL: 'https://api.atlascloud.ai/v1',
    apiKey: 'key',
  });
  expect(result.text).toBe('response');
});

it('routes Runcrate through the OpenAI-compatible endpoint', async () => {
  const model = {};
  (createOpenAI as jest.Mock).mockReturnValue(() => model);
  (generateText as jest.Mock).mockResolvedValue({
    text: 'response',
    usage: { inputTokens: 1, outputTokens: 1 },
    finishReason: 'stop',
  });

  await AISdkAdapter.generateCompletion({
    provider: 'runcrate',
    model: 'openai/gpt-oss-120b',
    apiKey: 'key',
  });

  expect(createOpenAI).toHaveBeenCalledWith({
    baseURL: 'https://api.runcrate.ai/v1',
    apiKey: 'key',
  });
});

it('runs Cheaper Inference through Chat Completions with the selected Vault key', async () => {
  const chat = jest.fn().mockReturnValue({ modelId: 'gpt-5.4-mini' });
  (createOpenAI as jest.Mock).mockReturnValue({ chat });
  (generateText as jest.Mock).mockResolvedValue({
    text: 'answer',
    usage: { inputTokens: 5, outputTokens: 2 },
    finishReason: 'stop',
  });

  const result = await AISdkAdapter.generateCompletion({
    provider: 'cheaperinference',
    model: 'gpt-5.4-mini',
    apiKey: 'vault-key',
    systemPrompt: 'test prompt',
  });

  expect(createOpenAI).toHaveBeenLastCalledWith({
    baseURL: 'https://api.cheaperinference.com/v1',
    apiKey: 'vault-key',
  });
  expect(chat).toHaveBeenCalledWith('gpt-5.4-mini');
  expect(result).toMatchObject({
    text: 'answer',
    model: 'cheaperinference/gpt-5.4-mini',
    usage: { promptTokens: 5, completionTokens: 2, totalTokens: 7 },
  });
});
