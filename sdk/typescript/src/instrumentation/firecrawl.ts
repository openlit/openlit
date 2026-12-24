/** Firecrawl: pages scraped, crawled, searched and extracted. */
import { context, createContextKey } from '@opentelemetry/api';
import type { Tool } from '../chat';
import { defineIntegration, type Patch } from '../integration';

/** Only these arguments are recorded: others can hold headers and credentials. */
const ARGUMENTS = ['url', 'urls', 'query', 'prompt', 'search', 'limit', 'schema', 'formats'];
const LARGE = new Set(['html', 'rawHtml', 'screenshot', 'audio', 'video']);
const FIRST: Record<string, string> = {
  search: 'query',
  batch_scrape: 'urls',
  start_batch_scrape: 'urls',
};
const IN_CALL = createContextKey('openlit.firecrawl');

/** Drop page sources and images. */
function readable(value: any): any {
  if (Array.isArray(value)) return value.map(readable);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => !LARGE.has(key) && item != null)
      .map(([key, item]) => [key, readable(item)])
  );
}

/** A tool, called as it is in Firecrawl's MCP server. */
const tool = (on: string, method: string, name: string): Patch<Tool> => ({
  on,
  method,
  start({ handler, args }) {
    // Methods that wait for a job start it with another one.
    if (context.active().getValue(IN_CALL)) return undefined;
    const [first, second] = args;
    const isOptions = typeof first === 'object' && !Array.isArray(first);
    const given = isOptions ? first : { ...second, [FIRST[name] ?? 'url']: first };
    const safe = ARGUMENTS.filter((key) => given?.[key] != null).map((key) => [key, given[key]]);
    return handler.startTool({
      toolName: `firecrawl_${name}`,
      toolType: 'extension',
      toolArguments: Object.fromEntries(safe),
      parentContext: context.active().setValue(IN_CALL, true),
    });
  },
  finish: (invocation, response) => invocation.setResult(readable(response)),
});

/** What the current client has, and the v1 client that the package still ships. */
const METHODS = {
  scrape: 'scrape',
  search: 'search',
  map: 'map',
  crawl: 'crawl',
  startCrawl: 'start_crawl',
  batchScrape: 'batch_scrape',
  startBatchScrape: 'start_batch_scrape',
  extract: 'extract',
  startExtract: 'start_extract',
  agent: 'agent',
  startAgent: 'start_agent',
  parse: 'parse',
};
const V1_METHODS = {
  scrapeUrl: 'scrape',
  search: 'search',
  mapUrl: 'map',
  crawlUrl: 'crawl',
  asyncCrawlUrl: 'start_crawl',
  batchScrapeUrls: 'batch_scrape',
  asyncBatchScrapeUrls: 'start_batch_scrape',
  extract: 'extract',
  asyncExtract: 'start_extract',
  deepResearch: 'deep_research',
};
const patches = (on: string, methods: Record<string, string>) =>
  Object.entries(methods).map(([method, name]) => tool(on, method, name));

export default defineIntegration('firecrawl', [
  {
    name: '@mendable/firecrawl-js',
    patches: [
      // The class apps use has copies of the methods of the one it extends.
      ...patches('FirecrawlClient.prototype', METHODS),
      ...patches('Firecrawl.prototype', METHODS),
      ...patches('FirecrawlAppV1.prototype', V1_METHODS),
    ],
  },
]);
