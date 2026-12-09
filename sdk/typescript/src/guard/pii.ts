/**
 * PII guard -- detects and optionally redacts personally identifiable
 * information, API keys, and secrets using regex patterns.
 *
 * Patterns must stay in sync with: sdk/python/src/openlit/guard/pii.py
 */

import { Guard, GuardAction, GuardPhase, GuardResult, makeGuardResult, GuardOptions } from './base';

interface PatternEntry {
  label: string;
  regex: RegExp;
}

// ---- API keys / tokens ----
const PATTERNS: PatternEntry[] = [
  { label: 'openai-api-key', regex: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/ },
  { label: 'anthropic-api-key', regex: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { label: 'aws-access-key', regex: /(?<![A-Za-z0-9/+=])AKIA[0-9A-Z]{16}(?![A-Za-z0-9/+=])/ },
  { label: 'gcp-api-key', regex: /AIza[0-9A-Za-z_-]{35}/ },
  { label: 'github-token', regex: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{36,}/ },
  { label: 'github-fine-grained', regex: /github_pat_[A-Za-z0-9_]{22,}/ },
  { label: 'stripe-key', regex: /(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{24,}/ },
  { label: 'slack-token', regex: /xox[bpoas]-[A-Za-z0-9-]{10,}/ },
  { label: 'slack-webhook', regex: /https:\/\/hooks\.slack\.com\/services\/T[A-Za-z0-9]+\/B[A-Za-z0-9]+\/[A-Za-z0-9]+/ },
  { label: 'twilio-api-key', regex: /SK[0-9a-fA-F]{32}/ },
  { label: 'sendgrid-api-key', regex: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/ },
  { label: 'mailgun-api-key', regex: /key-[0-9a-zA-Z]{32}/ },
  { label: 'azure-key', regex: /[0-9a-f]{32}/ },
  { label: 'heroku-api-key', regex: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ },
  // ---- PII ----
  { label: 'email', regex: /[a-zA-Z0-9_.+-]+@(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}/ },
  { label: 'phone-us', regex: /(?<!\d)(?:\+?1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)\d{3}[-.\s]?\d{4}(?!\d)/ },
  { label: 'ssn', regex: /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/ },
  // The second part is American Express: 15 digits, 4-6-5
  { label: 'credit-card', regex: /(?<!\d)(?:(?:4\d{3}|5[1-5]\d{2}|6(?:011|5\d{2}))[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{4}|3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5})(?!\d)/ },
  { label: 'ipv4', regex: /(?<!\d)(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}(?!\d)/ },
  // ---- Secrets / credentials ----
  { label: 'bearer-token', regex: /Bearer\s+[A-Za-z0-9_\-.~+/]+=*/i },
  { label: 'basic-auth', regex: /Basic\s+[A-Za-z0-9+/]+=*/i },
  // The whole block or, if it is cut off, the armor headers and base64 lines after
  // BEGIN; the last one can be short. Lines may carry a diff or quote prefix.
  { label: 'private-key', regex: /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----(?:BEGIN|END) )[\s\S])*-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|(?:(?:\s|\\[rn])+(?:[-+>|#][ \t]*)?(?:(?:Proc-Type|DEK-Info|Version|Comment): [^\r\n\\]*|[A-Za-z0-9+/=]{20,}))*(?:(?<=[A-Za-z0-9+/=]{20})(?:\r?\n|(?:\\r)?\\n)(?:[-+>|#][ \t]*)?[A-Za-z0-9+/]{1,19}={0,2}(?=[ \t]*(?:[\r\n\\"'`]|$)))?)/ },
  { label: 'connection-string', regex: /(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp):\/\/\S+/ },
  { label: 'env-secret', regex: /(?:password|secret|token|api_key|apikey)\s*[=:]\s*\S+/i },
];

export interface PIIOptions extends GuardOptions {
  customPatterns?: Record<string, string>;
}

export class PII extends Guard {
  readonly name = 'pii';
  readonly phases = [GuardPhase.PREFLIGHT, GuardPhase.POSTFLIGHT];

  private readonly _allPatterns: PatternEntry[];

  constructor(opts: PIIOptions = {}) {
    super({ action: opts.action ?? 'redact', maxScanLength: opts.maxScanLength });
    const extra: PatternEntry[] = [];
    if (opts.customPatterns) {
      for (const [label, pat] of Object.entries(opts.customPatterns)) {
        extra.push({ label, regex: new RegExp(pat, 'gi') });
      }
    }
    this._allPatterns = [
      ...PATTERNS.map(({ label, regex }) => ({
        label,
        regex: new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g'),
      })),
      ...extra,
    ];
  }

  evaluate(text: string): GuardResult {
    const matches: Array<{ label: string; start: number; end: number }> = [];

    for (const { label, regex } of this._allPatterns) {
      regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = regex.exec(text)) !== null) {
        matches.push({ label, start: m.index, end: m.index + m[0].length });
      }
    }

    if (matches.length === 0) {
      return makeGuardResult({ guardName: this.name });
    }

    const labels = [...new Set(matches.map((m) => m.label))].sort();
    const classification = labels.join(', ');
    const bestScore = Math.min(1.0, matches.length * 0.2 + 0.5);

    let transformedText: string | null = null;
    if (this._action === GuardAction.REDACT) {
      // Patterns can match overlapping spans of the same text. Every span's offsets
      // refer to the original string, so replacing them one at a time lets an earlier
      // replacement resize the string out from under a later one -- the later slice
      // then stops short and leaves the tail of the value in the output. Merge
      // overlapping spans first so each replacement covers a region no other touches.
      const ordered = matches
        .map((match, index) => ({ ...match, index }))
        .sort((a, b) => a.start - b.start || b.end - a.end || b.index - a.index);
      const spans: Array<{ label: string; start: number; end: number }> = [];
      for (const { label, start, end } of ordered) {
        const previous = spans[spans.length - 1];
        if (previous && start < previous.end) {
          previous.end = Math.max(previous.end, end);
        } else {
          spans.push({ label, start, end });
        }
      }
      // Spans are sorted and merged, so one pass over the original text avoids
      // rebuilding the whole string for every match.
      const pieces: string[] = [];
      let cursor = 0;
      for (const { label, start, end } of spans) {
        pieces.push(text.slice(cursor, start));
        pieces.push(`[REDACTED:${label}]`);
        cursor = end;
      }
      pieces.push(text.slice(cursor));
      transformedText = pieces.join('');
    }

    return makeGuardResult({
      action: this._action,
      score: Math.round(bestScore * 100) / 100,
      guardName: this.name,
      classification,
      explanation: `Detected ${matches.length} PII/secret match(es): ${classification}`,
      transformedText,
    });
  }
}
