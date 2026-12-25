import PromptHub from '../prompt-hub';
import Vault from '../vault';

jest.mock('../../config', () => ({
  __esModule: true,
  default: {
    applicationName: 'test-app',
    environment: 'test',
  },
}));

jest.mock('../../constant', () => ({
  OPENLIT_URL: 'http://127.0.0.1:3000',
}));

const originalEnv = process.env;

beforeEach(() => {
  jest.restoreAllMocks();
  process.env = { ...originalEnv };
  delete process.env.OPENLIT_URL;
  delete process.env.OPENLIT_API_KEY;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ err: null, res: {} }),
  });
});

afterAll(() => {
  process.env = originalEnv;
});

function sentRequest(): { url: string; authorization: string } {
  expect(global.fetch).toHaveBeenCalledTimes(1);
  const [url, options] = (global.fetch as jest.Mock).mock.calls[0];
  return { url, authorization: options.headers.Authorization };
}

describe.each([
  {
    name: 'PromptHub.getPrompts',
    path: '/api/prompt/get-compiled',
    call: (opts: { url?: string; apiKey?: string }) =>
      PromptHub.getPrompts({ name: 'greeting', ...opts }),
  },
  {
    name: 'Vault.getSecrets',
    path: '/api/vault/get-secrets',
    call: (opts: { url?: string; apiKey?: string }) =>
      Vault.getSecrets({ key: 'OPENAI_API_KEY', ...opts }),
  },
])('$name connection options', ({ path, call }) => {
  it('prefers explicit url and apiKey over the env vars', async () => {
    process.env.OPENLIT_URL = 'http://env-host:4000';
    process.env.OPENLIT_API_KEY = 'env-api-key';

    await call({ url: 'http://explicit-host:3000', apiKey: 'explicit-key' });

    expect(sentRequest()).toEqual({
      url: `http://explicit-host:3000${path}`,
      authorization: 'Bearer explicit-key',
    });
  });

  it('falls back to OPENLIT_URL and OPENLIT_API_KEY', async () => {
    process.env.OPENLIT_URL = 'http://env-host:4000';
    process.env.OPENLIT_API_KEY = 'env-api-key';

    await call({});

    expect(sentRequest()).toEqual({
      url: `http://env-host:4000${path}`,
      authorization: 'Bearer env-api-key',
    });
  });

  it('falls back to the default URL when nothing is set', async () => {
    await call({});

    expect(sentRequest()).toEqual({
      url: `http://127.0.0.1:3000${path}`,
      authorization: 'Bearer ',
    });
  });
});
