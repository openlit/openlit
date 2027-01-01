/**
 * Model pricing.
 *
 * A price list ships with the package, so prices are available immediately. The
 * current list is fetched in the background and never delays `init()` or a call.
 */
import { readFileSync } from 'node:fs';
import { context, diag, type Attributes } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
import { readData } from './data';

const PRICING_URL = 'https://raw.githubusercontent.com/openlit/openlit/main/assets/pricing.json';

interface ChatPrice {
  promptPrice?: number;
  completionPrice?: number;
  cacheReadPrice?: number;
  cacheCreationPrice?: number;
  /** For what stays in the cache for an hour, not a few minutes. */
  cacheCreation1hPrice?: number;
  /** The prices of a call with more input tokens than this. */
  longContext?: ChatPrice & { threshold: number };
}

export interface PriceTable {
  chat?: Record<string, ChatPrice>;
  embeddings?: Record<string, number>;
  images?: Record<string, Record<string, Record<string, number>>>;
  audio?: Record<string, number>;
  videos?: Record<string, number>;
}

export interface TokenCounts {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** The part of `cacheWrite` that is kept for an hour. */
  cacheWrite1h?: number;
}

type Models = (string | undefined)[];

/** Looks up what a call cost, in USD. Every method gives undefined when unpriced. */
export class Pricing {
  private table: PriceTable = {};

  /** Load prices from a file, a URL or an object, or the default list. */
  load(source?: string | PriceTable): void {
    if (typeof source === 'object') {
      this.set(source);
    } else if (source && !/^https?:/.test(source)) {
      this.set(readFile(source));
    } else {
      if (!source) this.set(readData<PriceTable>('pricing.json'));
      // Node takes a while to get `fetch` ready, which the app should not wait for.
      setImmediate(() => void this.refresh(source || PRICING_URL)).unref();
    }
  }

  /** Replace the whole price list. */
  set(table: PriceTable): void {
    this.table = table;
  }

  private async refresh(url: string): Promise<void> {
    try {
      // Our own request must not show up in the app's traces, or keep it running.
      const table = await context.with(suppressTracing(context.active()), async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return (await response.json()) as PriceTable;
      });
      if (
        [table?.chat, table?.embeddings, table?.images, table?.audio, table?.videos].some(
          (section) =>
            section &&
            typeof section === 'object' &&
            !Array.isArray(section) &&
            Object.keys(section).length
        )
      ) {
        this.table = table;
      }
    } catch (error) {
      diag.debug(`openlit: could not refresh pricing from ${url}`, error);
    }
  }

  /**
   * Price a model call.
   *
   * `input` includes cached tokens, as the GenAI conventions require. Cached tokens
   * are repriced only when the model lists a price for them.
   */
  chat(models: Models, tokens: TokenCounts): number | undefined {
    const usual = find(this.table.chat, models);
    if (!usual) return undefined;
    const { threshold, ...longer } = usual.longContext ?? {};
    const isLong = Number(threshold) > 0 && (tokens.input ?? 0) > Number(threshold);
    const price = isLong ? { ...usual, ...longer } : usual;
    const written = tokens.cacheWrite ?? 0;
    const hour =
      price.cacheCreation1hPrice == null ? 0 : Math.min(tokens.cacheWrite1h ?? 0, written);
    let cost = 0;
    let plain = tokens.input ?? 0;
    for (const [count, rate] of [
      [tokens.cacheRead, price.cacheReadPrice],
      [written - hour, price.cacheCreationPrice],
      [hour, price.cacheCreation1hPrice],
    ]) {
      if (count && rate != null) {
        cost += count * rate;
        plain -= count;
      }
    }
    cost += Math.max(plain, 0) * (price.promptPrice ?? 0);
    cost += (tokens.output ?? 0) * (price.completionPrice ?? 0);
    return cost / 1000;
  }

  /** Price an embeddings call. */
  embedding(models: Models, input: number): number | undefined {
    const price = find(this.table.embeddings, models);
    return price == null ? undefined : (input * price) / 1000;
  }

  /** Price generated images. */
  image(model: string, size: string, quality: string, count = 1): number | undefined {
    const price = find(this.table.images, [model])?.[quality]?.[size];
    return price == null ? undefined : price * count;
  }

  /** Price speech by characters, or a transcription by seconds. */
  audio(model: string, used: { characters: number } | { seconds: number }): number | undefined {
    const price = find(this.table.audio, [model]);
    if (price == null) return undefined;
    return 'characters' in used ? (used.characters * price) / 1000 : used.seconds * price;
  }

  /** Price generated video. */
  video(model: string, seconds: number): number | undefined {
    const price = find(this.table.videos, [model]);
    return typeof price === 'number' ? seconds * price : undefined;
  }
}

const HOUR_IN_CACHE = 'openlit.internal.cache_write_1h';

/**
 * Tell the processor how many tokens are kept for an hour, which costs more. The
 * conventions have no name for this, so it takes the number off the span again.
 */
export function noteHourInCache(
  target: { setAttribute(key: string, value: number): unknown },
  tokens: unknown
): void {
  if (typeof tokens === 'number' && tokens > 0) target.setAttribute(HOUR_IN_CACHE, tokens);
}

export function takeHourInCache(attributes: Attributes): number | undefined {
  const tokens = attributes[HOUR_IN_CACHE] as number | undefined;
  delete attributes[HOUR_IN_CACHE];
  return tokens;
}

function find<T>(prices: Record<string, T> | undefined, models: Models): T | undefined {
  if (!prices) return undefined;
  for (const model of models) {
    if (!model) continue;
    // Gateways prefix the maker: "openai/gpt-4o".
    for (const name of [model, model.slice(model.indexOf('/') + 1)]) {
      if (Object.hasOwn(prices, name)) return prices[name];
    }
  }
  return undefined;
}

function readFile(path: string): PriceTable {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as PriceTable;
  } catch (error) {
    diag.error(`openlit: could not read pricing file ${path}`, error);
    return {};
  }
}

export const pricing = new Pricing();
