/**
 * Hides secrets and personal data in what is recorded.
 *
 * Only telemetry changes: calls to models and tools are never touched. The patterns
 * are shared with the other SDKs, see `sdk/shared`.
 */
import { diag, type Attributes, type AttributeValue } from '@opentelemetry/api';
import { readData } from './data';

interface SharedPatterns {
  patterns: { label: string; regex: string; ignoreCase?: boolean; needles?: string[] }[];
  secretKeys: string[];
}

interface Pattern {
  label: string;
  regex: RegExp;
  needles?: string[];
}

// Identifiers, not text: hiding them would break up traces and dashboards.
const IDENTIFIER = /\.(id|name|model|version|version_hash|address)$/;
const SHORTEST = 6;

/** Replaces every match with `[REDACTED:<label>]`. */
export class Redactor {
  private readonly secretKeys: string[];
  private readonly patterns: Pattern[];

  constructor(extra: Record<string, string | RegExp> = {}) {
    const shared = readData<SharedPatterns>('redaction.json');
    this.secretKeys = shared.secretKeys;
    this.patterns = shared.patterns.map(({ label, regex, ignoreCase, needles }) => ({
      label,
      regex: new RegExp(regex, ignoreCase ? 'gi' : 'g'),
      needles: needles?.map((needle) => needle.toLowerCase()),
    }));
    for (const [label, pattern] of Object.entries(extra)) {
      try {
        const { source, flags } = new RegExp(pattern);
        this.patterns.push({ label, regex: new RegExp(source, flags.replace(/[gy]/g, '') + 'g') });
      } catch (error) {
        diag.error(`openlit: ignoring redaction pattern "${label}"`, error);
      }
    }
  }

  /** Redact one string. */
  text(text: string): string {
    if (text.length < SHORTEST) return text;
    // Looking for a fixed piece of a pattern first is what makes this fast.
    const lowered = text.toLowerCase();
    const found: { start: number; end: number; order: number; label: string }[] = [];
    this.patterns.forEach(({ label, regex, needles }, order) => {
      if (needles && !needles.some((needle) => lowered.includes(needle))) return;
      for (const match of text.matchAll(regex)) {
        if (match[0]) {
          found.push({ start: match.index, end: match.index + match[0].length, order, label });
        }
      }
    });
    if (!found.length) return text;
    found.sort((a, b) => a.start - b.start || b.end - a.end || a.order - b.order);
    // Matches can overlap. Join those first, so that no tail of one is left.
    const spans: { start: number; end: number; label: string }[] = [];
    for (const { start, end, label } of found) {
      const last = spans.at(-1);
      if (last && start < last.end) last.end = Math.max(last.end, end);
      else spans.push({ start, end, label });
    }
    let result = '';
    let cursor = 0;
    for (const { start, end, label } of spans) {
      result += `${text.slice(cursor, start)}[REDACTED:${label}]`;
      cursor = end;
    }
    return result + text.slice(cursor);
  }

  /** Redact the text anywhere inside a value, keeping its shape. */
  value(value: unknown): unknown {
    if (typeof value === 'string') return this.text(value);
    if (Number.isInteger(value)) {
      const text = String(value);
      const redacted = this.text(text);
      return redacted === text ? value : redacted;
    }
    if (Array.isArray(value)) return value.map((item) => this.value(item));
    if (typeof value !== 'object' || value === null) return value;
    const isPart = 'type' in value;
    if (isPart && value.type === 'blob') return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (isPart && (key === 'type' || key === 'id')) return [key, item];
        const name = this.text(key);
        if (item && this.isSecret(key)) return [name, '[REDACTED:secret]'];
        return [name, this.value(item)];
      })
    );
  }

  /** Redact attributes in place. */
  attributes(attributes: Attributes): void {
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === 'number' || typeof value === 'boolean' || IDENTIFIER.test(key)) continue;
      attributes[key] = mapContent(value, (content) => this.value(content));
    }
  }

  private isSecret(key: string): boolean {
    const name = key.toLowerCase().replaceAll('_', '').replaceAll('-', '');
    return name === 'token' || this.secretKeys.some((secret) => name.endsWith(secret));
  }
}

/** Change a value that may be JSON text, as span attributes hold messages. */
export function mapContent(
  value: AttributeValue | undefined,
  change: (content: unknown) => unknown
): AttributeValue | undefined {
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) {
    let content: unknown;
    try {
      content = JSON.parse(value);
    } catch {
      // Text that only looks like JSON.
      return change(value) as AttributeValue;
    }
    return JSON.stringify(change(content));
  }
  return change(value) as AttributeValue;
}
