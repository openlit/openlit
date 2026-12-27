/** Fingerprints an agent's definition, so a change to it shows up as a new version. */
import { createHash } from 'node:crypto';

export interface AgentDefinition {
  systemInstructions?: unknown;
  toolDefinitions?: unknown;
  model?: string;
  provider?: string;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
}

const CACHE_SIZE = 256;
const cache = new Map<string, string>();

/**
 * Hash the parts of an agent that change how it behaves.
 *
 * Every SDK has to get the same result: see `sdk/shared/cases/version_hash.json`.
 */
export function agentVersionHash(definition: AgentDefinition): string {
  const key = JSON.stringify(definition);
  const known = cache.get(key);
  if (known) return known;
  const payload = {
    sp: systemText(parse(definition.systemInstructions)).split(/\s+/).filter(Boolean).join(' '),
    tools: tools(parse(definition.toolDefinitions)),
    model: definition.model ?? '',
    cfg: {
      temperature: round(definition.temperature),
      top_p: round(definition.topP),
      max_tokens: definition.maxTokens == null ? null : Math.trunc(definition.maxTokens),
      provider: definition.provider ?? '',
    },
  };
  const hash = createHash('sha1')
    .update(JSON.stringify(sorted(payload)))
    .digest('hex')
    .slice(0, 16);
  if (cache.size >= CACHE_SIZE) cache.delete(cache.keys().next().value!);
  cache.set(key, hash);
  return hash;
}

/** Span attributes hold instructions and tools as JSON text. */
function parse(value: unknown): unknown {
  if (typeof value !== 'string' || !value.startsWith('[')) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function tools(value: unknown): { n: string; s: unknown }[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((tool) => tool?.name)
    .map((tool) => ({
      n: tool.name as string,
      s: tool.parameters ?? tool.input_schema ?? tool.schema ?? null,
    }))
    .sort((a, b) => byCodePoint(a.n, b.n));
}

function systemText(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || !value.length) return '';
  // Key order is part of the hash: type, content, then the rest by name.
  const rank = (key: string) => ['type', 'content'].indexOf(key) >>> 0;
  return JSON.stringify(
    value.map((part) =>
      part && typeof part === 'object'
        ? Object.fromEntries(
            Object.entries(part).sort(([a], [b]) => rank(a) - rank(b) || byCodePoint(a, b))
          )
        : part
    )
  );
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(([key, item]) => [key, sorted(item)])
  );
}

function byCodePoint(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function round(value: number | undefined): number | null {
  return value == null || Number.isNaN(value) ? null : Math.round(value * 1000) / 1000;
}
