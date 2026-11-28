import OpenlitConfig from '../config';
import { OPENLIT_URL } from '../constant';
import { VaultOptions } from '../types';

// Environment variables that change how Node or spawned processes load code or
// route traffic. The vault must never set these via shouldSetEnv, even if the
// backend returns them, so a spoofed/MITM'd response cannot gain code execution.
const UNSAFE_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BUN_INSTALL',
  'NPM_CONFIG_REGISTRY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NODE_TLS_REJECT_UNAUTHORIZED',
]);

export function isUnsafeEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return (
    UNSAFE_ENV_KEYS.has(upper) ||
    upper.startsWith('LD_') ||
    upper.startsWith('DYLD_') ||
    upper.endsWith('_PROXY')
  );
}

export default class Vault {
  static async getSecrets(options: VaultOptions) {
    const url = process.env.OPENLIT_URL || options.url || OPENLIT_URL;
    const apiKey = process.env.OPENLIT_API_KEY || options.apiKey || '';

    const metaProperties = {
      applicationName: OpenlitConfig.applicationName,
      environment: OpenlitConfig.environment,
    };

    try {
      const vaultResponse = await fetch(`${url}/api/vault/get-secrets`, {
        method: 'POST',
        body: JSON.stringify({
          key: options.key,
          tags: options.tags,
          metaProperties,
          source: 'ts-sdk',
        }),
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      })
        .then(async (response: any) => {
          if (!response.ok) {
            return {
              err: `Openlit Error : HTTP error! Status: ${response.status}`,
            };
          }
          return response.json();
        })
        .then((resp: any) => {
          return resp;
        });

      const { res = {} } = vaultResponse;
      if (options.shouldSetEnv) {
        Object.entries(res).forEach(([key, value]: [string, unknown]) => {
          // Only inject plain, app-level secrets. Refuse runtime-sensitive
          // variables so a compromised or MITM'd vault endpoint can't turn
          // `shouldSetEnv` into code execution / traffic redirection (e.g.
          // NODE_OPTIONS=--require …, PATH, LD_PRELOAD, proxy settings), and
          // skip non-string values and malformed names.
          if (typeof value !== 'string') return;
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return;
          if (isUnsafeEnvKey(key)) {
            console.warn(
              `openlit vault: refusing to set a runtime-sensitive environment variable '${key}'`,
            );
            return;
          }
          process.env[key] = value;
        });
      }

      return vaultResponse;
    } catch (e: any) {
      console.log(e);
      if (e && typeof e.toString === 'function') {
        return {
          err: `Openlit Error : ${e.toString()}`,
          data: null,
        };
      }

      return {
        err: `Openlit Error : ${e}`,
      };
    }
  }
}
