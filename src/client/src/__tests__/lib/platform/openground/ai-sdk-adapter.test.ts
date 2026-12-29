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

it('routes Xindu through its OpenAI-compatible chat completions endpoint and preserves cache token usage', async () => {
  const model = {};
  const chat = jest.fn(() => model);
  (createOpenAI as jest.Mock).mockReturnValue(Object.assign(jest.fn(), { chat }));
  (generateText as jest.Mock).mockResolvedValue({
    text: 'xindu response',
    usage: {
      inputTokens: 120,
      outputTokens: 8,
      inputTokenDetails: { cacheReadTokens: 80, cacheWriteTokens: 10 },
    },
    finishReason: 'stop',
  });

  const result = await AISdkAdapter.generateCompletion({
    provider: 'xindu',
    model: 'deepseek-v3.2',
    apiKey: 'xd-test-key',
  });

  expect(createOpenAI).toHaveBeenCalledWith({
    baseURL: 'https://xindu.xyz/v1',
    apiKey: 'xd-test-key',
  });
  expect(chat).toHaveBeenCalledWith('deepseek-v3.2');
  expect(result).toEqual({
    text: 'xindu response',
    usage: {
      promptTokens: 120,
      completionTokens: 8,
      totalTokens: 128,
      cacheReadTokens: 80,
      cacheCreationTokens: 10,
    },
    finishReason: 'stop',
    model: 'xindu/deepseek-v3.2',
  });
});

it('forwards config.maxTokens as AI SDK v6 maxOutputTokens', async () => {
  const model = { modelId: 'gpt-5.4' };
  const chat = jest.fn(() => model);
  (createOpenAI as jest.Mock).mockReturnValue(Object.assign(jest.fn(), { chat }));
  (generateText as jest.Mock).mockResolvedValue({
    text: 'bounded',
    usage: { inputTokens: 5, outputTokens: 10 },
    finishReason: 'stop',
  });

  await AISdkAdapter.generateCompletion({
    provider: 'xindu',
    model: 'gpt-5.4',
    apiKey: 'xd-test-key',
    systemPrompt: 'Say hi',
    temperature: 0.4,
    topP: 0.9,
    maxTokens: 512,
  });

  expect(generateText).toHaveBeenCalledWith({
    model,
    prompt: 'Say hi',
    temperature: 0.4,
    topP: 0.9,
    maxOutputTokens: 512,
  });
  const callArgs = (generateText as jest.Mock).mock.calls[0][0];
  expect(callArgs).not.toHaveProperty('maxTokens');
});
