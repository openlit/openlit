import { Custom } from '../custom';
import { PII } from '../pii';
import { GuardAction } from '../base';
import { isUnsafeEnvKey } from '../../features/vault';

describe('guard security hardening', () => {
  describe('Custom guard does not leak the matched substring', () => {
    it('reports only the guard name in the explanation', () => {
      const secret = 'sk-supersecret-abcdef0123456789';
      const guard = new Custom({ pattern: 'sk-[a-z0-9]+', action: 'deny' });
      const result = guard.evaluate(`key is ${secret}`);
      expect(result.action).toBe(GuardAction.DENY);
      expect(result.explanation).not.toContain(secret);
      expect(result.explanation).not.toContain('sk-');
    });
  });

  describe('redaction preserves content beyond the scan cap', () => {
    it('re-appends the untouched tail after redacting within the cap', () => {
      // Cap at 30 chars: the email is redacted within the cap, and the tail
      // after the cap must survive rather than being silently dropped.
      const head = 'contact a@b.com now ';
      const tail = 'X'.repeat(200);
      const guard = new PII({ action: 'redact', maxScanLength: head.length });
      const result = guard.run(head + tail, 'preflight' as any);
      expect(result.transformedText).not.toBeNull();
      expect(result.transformedText).toContain('[REDACTED:email]');
      expect(result.transformedText!.endsWith(tail)).toBe(true);
    });
  });

  describe('vault isUnsafeEnvKey', () => {
    it('flags runtime-sensitive variables', () => {
      for (const k of [
        'NODE_OPTIONS',
        'NODE_EXTRA_CA_CERTS',
        'NODE_TLS_REJECT_UNAUTHORIZED',
        'OPENSSL_CONF',
        'SSL_CERT_FILE',
        'PATH',
        'BASH_ENV',
        'GIT_SSH_COMMAND',
        'PYTHONPATH',
        'LD_PRELOAD',
        'LD_LIBRARY_PATH',
        'DYLD_INSERT_LIBRARIES',
        'HTTPS_PROXY',
        'http_proxy',
      ]) {
        expect(isUnsafeEnvKey(k)).toBe(true);
      }
    });

    it('allows ordinary application secrets', () => {
      for (const k of ['OPENAI_API_KEY', 'DB_PASSWORD', 'MY_SERVICE_TOKEN', 'STRIPE_KEY']) {
        expect(isUnsafeEnvKey(k)).toBe(false);
      }
    });
  });
});
