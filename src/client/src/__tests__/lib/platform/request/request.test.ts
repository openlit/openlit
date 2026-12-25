jest.mock('@/lib/db-config', () => ({
  getDBConfigByIdForBackground: jest.fn().mockResolvedValue({ database: 'openlit' }),
  getDBConfigByUser: jest.fn(),
}));
jest.mock('@/lib/platform/common', () => {
  const collector = jest.fn();
  return {
    dataCollector: collector,
    connectorDataCollector: collector,
    intelligenceDataCollector: collector,
    OTEL_TRACES_TABLE_NAME: 'otel_traces',
  };
});

import {
  getRequestPerTime,
  getTotalRequests,
  getAverageRequestDuration,
  getRequestsConfig,
  getRequests,
	getTraceSummaries,
	getTraceSummarySeries,
  getRequestViaSpanId,
  getRequestViaTraceId,
  getHeirarchyViaSpanId,
  getRequestExist,
  getAttributeKeys,
} from '@/lib/platform/request/index';
import { dataCollector } from '@/lib/platform/common';

const baseParams = {
  timeLimit: {
    start: new Date('2024-01-01'),
    end: new Date('2024-01-31'),
    type: '1M',
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  (dataCollector as jest.Mock).mockResolvedValue({ data: [], err: null });
});

describe('getRequestPerTime', () => {
  it('calls dataCollector with time-series request query', async () => {
    await getRequestPerTime(baseParams);
    expect(dataCollector).toHaveBeenCalledTimes(1);
    const { query } = (dataCollector as jest.Mock).mock.calls[0][0];
    expect(query).toContain('total');
    expect(query).toContain('request_time');
    expect(query).toContain('GROUP BY');
  });
});

describe('getTotalRequests', () => {
  it('builds JOIN query for current/previous comparison', async () => {
    await getTotalRequests(baseParams);
    expect(dataCollector).toHaveBeenCalledTimes(1);
    const { query } = (dataCollector as jest.Mock).mock.calls[0][0];
    expect(query).toContain('total_requests');
    expect(query).toContain('JOIN');
    expect(query).toContain('previous_total_requests');
  });
});

describe('getAverageRequestDuration', () => {
  it('builds JOIN query for duration comparison', async () => {
    await getAverageRequestDuration(baseParams);
    expect(dataCollector).toHaveBeenCalledTimes(1);
    const { query } = (dataCollector as jest.Mock).mock.calls[0][0];
    expect(query).toContain('average_duration');
    expect(query).toContain('JOIN');
    expect(query).toContain('previous_average_duration');
  });
});

describe('getRequestsConfig', () => {
  it('queries providers, models, traceTypes, applicationNames, environments', async () => {
    await getRequestsConfig(baseParams);
    expect(dataCollector).toHaveBeenCalledTimes(1);
    const { query } = (dataCollector as jest.Mock).mock.calls[0][0];
    expect(query).toContain('providers');
    expect(query).toContain('models');
    expect(query).toContain('totalRows');
    expect(query).toContain('services');
    // Provider dropdown folds the current OTel key and the legacy fallback.
    expect(query).toContain("gen_ai.provider.name");
    expect(query).toContain("gen_ai.system");
    expect(query).toContain("deployment.environment");
  });
});

describe('getRequests', () => {
	it('keeps the selected database configuration on every ClickHouse read', async () => {
		(dataCollector as jest.Mock)
			.mockResolvedValueOnce({ data: [{ total: 1 }], err: null })
			.mockResolvedValueOnce({ data: [], err: null });

		await getRequests({ ...baseParams, databaseConfigId: 'db-1' });

		expect(dataCollector).toHaveBeenNthCalledWith(
			1,
			expect.any(Object),
			'query',
			'db-1'
		);
		expect(dataCollector).toHaveBeenNthCalledWith(
			2,
			expect.any(Object),
			'query',
			'db-1'
		);
	});

  it('calls dataCollector twice (count + data) and returns records', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 42 }], err: null })
      .mockResolvedValueOnce({ data: [{ SpanId: 'abc' }], err: null });

    const result = await getRequests({ ...baseParams, limit: 10, offset: 0 });
    expect(dataCollector).toHaveBeenCalledTimes(2);
    expect(result.total).toBe(42);
    expect(result.records).toEqual([{ SpanId: 'abc' }]);
  });

  it('returns err when count query fails', async () => {
    (dataCollector as jest.Mock).mockResolvedValueOnce({ data: null, err: 'DB error' });
    const result = await getRequests(baseParams);
    expect(result.err).toBe('DB error');
  });

  it('applies sorting when provided', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 5 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests({
      ...baseParams,
      sorting: { type: 'Timestamp', direction: 'ASC' },
    });
    const { query } = (dataCollector as jest.Mock).mock.calls[1][0];
    expect(query).toContain('ORDER BY Timestamp ASC');
  });

  it('applies toFloat64OrZero ORDER BY for cost sorting', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 5 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests({
      ...baseParams,
      sorting: { type: 'gen_ai.usage.cost', direction: 'DESC' },
    });
    const { query } = (dataCollector as jest.Mock).mock.calls[1][0];
    expect(query).toContain('toFloat64OrZero(gen_ai.usage.cost)');
  });

  it('applies toInt32OrZero ORDER BY for tokens sorting', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 5 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests({
      ...baseParams,
      sorting: { type: 'gen_ai.usage.prompt_tokens', direction: 'ASC' },
    });
    const { query } = (dataCollector as jest.Mock).mock.calls[1][0];
    expect(query).toContain('toInt32OrZero(gen_ai.usage.prompt_tokens)');
  });

  it('does not interpolate injected ORDER BY type or direction', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 5 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null })
      .mockResolvedValueOnce({ data: [{ total: 5 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests({
      ...baseParams,
      sorting: { type: 'Timestamp; DROP TABLE', direction: 'ASC' },
    });
    const typeQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(typeQuery).toContain('ORDER BY Timestamp DESC');
    expect(typeQuery).not.toContain('DROP TABLE');

    await getRequests({
      ...baseParams,
      sorting: { type: 'Timestamp', direction: 'ASC; SELECT 1' },
    });
    const directionQuery = (dataCollector as jest.Mock).mock.calls[3][0].query as string;
    expect(directionQuery).toContain('ORDER BY Timestamp DESC');
    expect(directionQuery).not.toContain('SELECT 1');
  });

  it('lists one matching span per trace when generation-health chips are on', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 3 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests({
      ...baseParams,
      selectedConfig: { generationHealth: ['truncated'] },
    } as typeof baseParams & { selectedConfig: { generationHealth: string[] } });

    const countQuery = (dataCollector as jest.Mock).mock.calls[0][0].query as string;
    const listQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(countQuery).toContain('uniqExact(TraceId)');
    expect(countQuery).not.toContain('COUNT(*)');
    expect(listQuery).toContain('LIMIT 1 BY TraceId');
  });

  it('lists one matching span per trace when the agent-loop chip is on', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 2 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests({
      ...baseParams,
      selectedConfig: { agentLoop: true },
    } as typeof baseParams & { selectedConfig: { agentLoop: boolean } });

    const countQuery = (dataCollector as jest.Mock).mock.calls[0][0].query as string;
    const listQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(countQuery).toContain('uniqExact(TraceId)');
    expect(listQuery).toContain('LIMIT 1 BY TraceId');
  });

  it('keeps span-level counts, one per distinct span, when generation-health chips are off', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 3 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getRequests(baseParams);

    const countQuery = (dataCollector as jest.Mock).mock.calls[0][0].query as string;
    const listQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    // Rows without a SpanId each count as their own span.
    expect(countQuery).toContain('uniqExact(TraceId, if(empty(SpanId), toString(generateUUIDv4()), SpanId))');
    expect(countQuery).not.toContain('COUNT(*)');
    // Both the id page and the row read collapse duplicate exports of a span.
    expect(listQuery.split('LIMIT 1 BY TraceId, if(empty(SpanId), toString(generateUUIDv4()), SpanId)')).toHaveLength(3);
    expect(listQuery).not.toMatch(/LIMIT 1 BY TraceId\s*\n/);
  });
});

describe('getRequests id paging', () => {
  it('pages on span identity first and reads full rows only for that page', async () => {
    await getRequests({ ...baseParams, limit: 10, offset: 20 });
    const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(query).toMatch(/^SELECT \*\s+FROM/);
    // Tuple IN, kept inside the window so the row read still prunes partitions.
    const [outer] = query.split('AND (Timestamp, TraceId, SpanId) IN (');
    expect(outer).toContain('Timestamp >= parseDateTimeBestEffort');
    expect(outer).toContain('Timestamp <= parseDateTimeBestEffort');
    expect(query).toMatch(/IN \(\s*SELECT Timestamp, TraceId, SpanId\s+FROM/);
    expect(query.match(/OFFSET/g)).toHaveLength(1);
    expect(query).toContain('LIMIT 10\n\t\t\tOFFSET 20');
    // The page's row order survives the second read, with the offset consumed.
    expect(query.match(/ORDER BY Timestamp desc/g)).toHaveLength(2);
    expect(query.match(/LIMIT 10/g)).toHaveLength(1);
  });

  it('shows every span exactly once when a span was exported twice', async () => {
    const pageSize = 3;
    // Sorted stored rows: positions 2 and 3 are one span exported twice.
    const ids = ['a', 'b', 'dup', 'dup', 'c', 'd', 'e'];
    const unique = (rows: string[]) => rows.filter((id, i) => rows.indexOf(id) === i);
    // Simulates ClickHouse: LIMIT 1 BY collapses repeats before LIMIT/OFFSET.
    (dataCollector as jest.Mock).mockImplementation(async ({ query }) => {
      const limitBy = query.includes('LIMIT 1 BY TraceId, if(empty(SpanId), toString(generateUUIDv4()), SpanId)');
      if (!query.includes('OFFSET')) {
        const total = query.includes('uniqExact(TraceId, if(empty(SpanId), toString(generateUUIDv4()), SpanId))') ? unique(ids).length : ids.length;
        return { data: [{ total }], err: null };
      }
      const offset = Number(query.match(/OFFSET (\d+)/)[1]);
      const sorted = limitBy ? unique(ids) : ids;
      const page = new Set(sorted.slice(offset, offset + pageSize));
      const rows = ids.filter((id) => page.has(id));
      return { data: limitBy ? unique(rows) : rows, err: null };
    });

    const shown: string[] = [];
    let total = 0;
    for (let offset = 0; offset === 0 || offset < total; offset += pageSize) {
      const result = await getRequests({ ...baseParams, limit: pageSize, offset });
      total = result.total;
      shown.push(...(result.records as string[]));
    }
    expect(total).toBe(6);
    expect(shown).toEqual(['a', 'b', 'dup', 'c', 'd', 'e']);
  });

  it('pages with the filter and re-checks it only on the page rows', async () => {
    await getRequests({
      ...baseParams,
      selectedConfig: { models: ['gpt-4'] },
    } as any);
    const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    const [outer, rest] = query.split('SELECT Timestamp, TraceId, SpanId');
    const [page, afterPage] = rest.split(/\n\t\t\)/);
    // The window read before the id match never runs the filter.
    expect(outer).not.toContain('gpt-4');
    expect(page).toContain('gpt-4');
    // After the id match, so a copy that doesn't match is dropped from the page.
    expect(afterPage).toMatch(/^\s*AND \(.*gpt-4/);
  });

  it('shows the copy that matched the filter when copies of a span differ', async () => {
    await getRequests({
      timeLimit: { start: new Date('2024-01-01'), end: new Date('2024-01-02'), type: 'CUSTOM' },
      selectedConfig: { search: 'refund' },
    } as any);
    const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    const pageEnd = query.indexOf('OFFSET 0');
    const recheck = query.indexOf("positionCaseInsensitiveUTF8(StatusMessage, 'refund')", pageEnd);
    expect(recheck).toBeGreaterThan(pageEnd);
    // Then the remaining copies are ordered so the same one always wins.
    expect(query.slice(recheck)).toMatch(
      /ORDER BY Timestamp desc, length\(SpanAttributes\) DESC, \(StatusCode IN [^)]+\)\) DESC, Duration DESC, cityHash64\(SpanAttributes, ResourceAttributes, StatusCode\) DESC\s+LIMIT 1 BY TraceId, if\(empty\(SpanId\)/
    );
  });

  it('re-checks row-level filters on the page rows when generation-health chips are on', async () => {
    await getRequests({
      ...baseParams,
      selectedConfig: { generationHealth: ['truncated'], models: ['gpt-4'] },
    } as any);
    const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    const [outer, rest] = query.split('SELECT Timestamp, TraceId, SpanId');
    const afterPage = rest.split(/\n\t\t\)/)[1];
    expect(outer).not.toContain('gpt-4');
    // The truncation chip is a row predicate, so a copy without it is dropped.
    expect(afterPage).toMatch(/^\s*AND \(.*gpt-4/s);
    expect(afterPage).toContain('max_tokens');
  });

  it('re-checks row-level filters but not the agent-loop subquery when the loop chip is on', async () => {
    await getRequests({
      timeLimit: { start: new Date('2024-01-01'), end: new Date('2024-01-02'), type: 'CUSTOM' },
      selectedConfig: { agentLoop: true, search: 'refund' },
    } as any);
    const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    const pageEnd = query.indexOf('OFFSET 0');
    const afterPage = query.slice(pageEnd);
    expect(afterPage).toContain("positionCaseInsensitiveUTF8(StatusMessage, 'refund')");
    // The loop subquery scans the window, so it runs only inside the page query.
    expect(query.slice(0, pageEnd)).toContain('tool_rows');
    expect(afterPage).not.toContain('tool_rows');
    expect(afterPage).toMatch(/LIMIT 1 BY TraceId\s*$/);
  });

  it('shows the matching copy of a span when the page is one row per trace', async () => {
    // Two stored copies of span s1: only the second carries the search term.
    const copies = [
      { TraceId: 't1', SpanId: 's1', StatusMessage: 'ok', attrs: 3 },
      { TraceId: 't1', SpanId: 's1', StatusMessage: 'refund issued', attrs: 1 },
    ];
    // Simulates ClickHouse: the row read keeps copies matching the trailing
    // AND, then LIMIT 1 BY keeps the first by the copy order (most attributes).
    (dataCollector as jest.Mock).mockImplementation(async ({ query }) => {
      if (!query.includes('OFFSET')) return { data: [{ total: 1 }], err: null };
      const afterPage = query.slice(query.indexOf('OFFSET'));
      const recheck = afterPage.includes("positionCaseInsensitiveUTF8(StatusMessage, 'refund')");
      const kept = copies
        .filter((row) => !recheck || row.StatusMessage.includes('refund'))
        .sort((a, b) => b.attrs - a.attrs);
      return { data: kept.slice(0, 1), err: null };
    });

    const result = await getRequests({
      timeLimit: { start: new Date('2024-01-01'), end: new Date('2024-01-02'), type: 'CUSTOM' },
      selectedConfig: { agentLoop: true, search: 'refund' },
    } as any);

    expect(result.records).toEqual([expect.objectContaining({ StatusMessage: 'refund issued' })]);
  });

  it('keeps the requested sort and one-row-per-trace paging on both reads', async () => {
    await getRequests({
      ...baseParams,
      sorting: { type: 'Duration', direction: 'asc' },
      selectedConfig: { generationHealth: ['truncated'] },
    } as any);
    const query = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(query.match(/ORDER BY Duration ASC/g)).toHaveLength(2);
    expect(query.match(/LIMIT 1 BY TraceId/g)).toHaveLength(2);
  });
});

describe('getTraceSummaries', () => {
  it('counts unique traces and returns one root-oriented row per trace', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 3 }], err: null })
      .mockResolvedValueOnce({
        data: [{ TraceId: 'trace-1', SpanId: 'root-1', SpanCount: 4 }],
        err: null,
      });

    const result = await getTraceSummaries({ ...baseParams, limit: 10, offset: 0 });

    expect(result.total).toBe(3);
    expect(result.records).toEqual([
      { TraceId: 'trace-1', SpanId: 'root-1', SpanCount: 4 },
    ]);
    const countQuery = (dataCollector as jest.Mock).mock.calls[0][0].query;
    const listQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(countQuery).toContain('uniqExact(TraceId)');
    // The page is one scalar subquery, so its filters scan the window once.
    expect(listQuery).toContain(') AS page_ids');
    expect(listQuery).not.toContain('JOIN');
    // Heavy map columns are read for the page's traces, not the whole window.
    expect(listQuery).toMatch(/WHERE t\.Timestamp >= .* AND t\.TraceId IN \(SELECT arrayJoin\(page_ids\)\)/);
    // Rows come back in page order, with TraceId settling ties.
    expect(listQuery).toContain('ORDER BY TraceStart DESC, TraceId');
    expect(listQuery).toContain('ORDER BY indexOf(page_ids, t.TraceId)');
    expect(listQuery).toContain("t.ParentSpanId = '0000000000000000'");
    expect(listQuery).toContain('t.SpanId');
    expect(listQuery).toContain('t.Timestamp >= parseDateTimeBestEffort');
    expect(listQuery).toContain('LIMIT 10');
    expect(listQuery).toContain('OFFSET 0');
    // One page LIMIT, plus the LIMIT 1 BY that drops duplicate span rows
    // before span, error and token totals are aggregated.
    expect(listQuery.match(/LIMIT \d+\n/g)).toHaveLength(1);
    expect(listQuery).toMatch(
      /ORDER BY t\.TraceId, t\.SpanId, length\(t\.SpanAttributes\) DESC.*\s+LIMIT 1 BY t\.TraceId, if\(empty\(t\.SpanId\), toString\(generateUUIDv4\(\)\), t\.SpanId\)\s*\) AS t\s*GROUP BY t\.TraceId/
    );
    // A span is an error when any of its copies is, whichever copy is kept.
    expect(listQuery).toMatch(/max\(t\.StatusCode IN [^)]+\)\) OVER \(\s*PARTITION BY t\.TraceId, if\(empty\(t\.SpanId\)/);
    expect(listQuery).toContain('CAST(countIf(t.SpanError) AS INTEGER) AS ErrorCount');
    expect(listQuery).toContain("if(countIf(t.SpanError) > 0, 'STATUS_CODE_ERROR'");
    expect(listQuery).not.toMatch(/SELECT \*\s+FROM \S+ AS t/);
    expect(listQuery).not.toContain('argMin(Events');
    expect(listQuery).not.toContain('argMin(Links');
    expect(listQuery).toContain('AS SpanCount');
    expect(listQuery).toContain('AS ErrorCount');
    // Token totals read every mapped attribute, fall back to input plus output
    // tokens, and count wrapper spans only when no model-call span has usage.
    const total =
      "coalesce(nullIf(toInt64OrZero(t.SpanAttributes['gen_ai.usage.total_tokens']), 0), " +
      "nullIf(toInt64OrZero(t.SpanAttributes['gen_ai.client.token.usage']), 0), " +
      "nullIf(toInt64OrZero(t.SpanAttributes['total_tokens']), 0), 0)";
    const input =
      "coalesce(nullIf(toInt64OrZero(t.SpanAttributes['gen_ai.usage.input_tokens']), 0), " +
      "nullIf(toInt64OrZero(t.SpanAttributes['gen_ai.client.token.usage.input']), 0), " +
      "nullIf(toInt64OrZero(t.SpanAttributes['input_tokens']), 0), " +
      "nullIf(toInt64OrZero(t.SpanAttributes['prompt_tokens']), 0), 0)";
    const spanTokens = `if(${total} > 0, ${total}, ${input} + `;
    expect(listQuery).toContain(`SUMIf(${spanTokens}`);
    expect(listQuery).toContain(
      "t.SpanAttributes['gen_ai.operation.name'] NOT IN ('invoke_agent', 'invoke_workflow', " +
        "'create_agent', 'execute_task', 'execute_tool', 'agent', 'task', 'execution'))"
    );
    expect(listQuery).toContain(`SUM(${spanTokens}`);
    expect(listQuery).toContain('AS TraceTokens');
    expect(listQuery).toContain('ORDER BY indexOf(page_ids, t.TraceId)');
  });

  it('honors an ascending timestamp sort on the paged trace ids', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ total: 1 }], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getTraceSummaries({
      ...baseParams,
      limit: 10,
      offset: 0,
      sorting: { type: 'Timestamp', direction: 'asc' },
    });

    const listQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(listQuery).toContain('ORDER BY TraceStart ASC');
    expect(listQuery).toContain('ORDER BY indexOf(page_ids, t.TraceId)');
  });

  it('returns the count error without running the list query', async () => {
    (dataCollector as jest.Mock).mockResolvedValueOnce({
      data: null,
      err: 'count failed',
    });

    const result = await getTraceSummaries(baseParams);

    expect(result.err).toBe('count failed');
    expect(dataCollector).toHaveBeenCalledTimes(1);
  });
});

it('counts unique trace IDs in the ClickHouse trace volume series', async () => {
  (dataCollector as jest.Mock).mockResolvedValueOnce({ data: [{ label: '2024/01', count: 2 }], err: null });

  const result = await getTraceSummarySeries(baseParams);

  expect(result.total).toBe(2);
  const query = (dataCollector as jest.Mock).mock.calls[0][0].query as string;
  expect(query).toContain('uniqExact(TraceId)');
  expect(query).toContain('FROM');
  // Cost and tokens come from one copy of each span, not every stored row.
  expect(query).toMatch(/GROUP BY TraceId, if\(empty\(SpanId\), toString\(generateUUIDv4\(\)\), SpanId\)\)/);
  expect(query).toContain('CAST(SUM(SpanCost) AS FLOAT) AS cost');
  expect(query).not.toMatch(/SUM\(toFloat64OrZero/);
});

describe('span content search', () => {
  const searchParams = {
    timeLimit: {
      start: new Date('2024-01-01'),
      end: new Date('2024-01-02'),
      type: 'CUSTOM',
    },
    selectedConfig: { search: 'refund' },
  };
  const wideSearchParams = { ...searchParams, timeLimit: baseParams.timeLimit };
  const queries = () =>
    (dataCollector as jest.Mock).mock.calls.map(([{ query }]) => query as string);

  it('applies search to the span list and its count', async () => {
    await getRequests(searchParams);
    expect(queries()).toHaveLength(2);
    queries().forEach((query) =>
      expect(query).toContain("positionCaseInsensitiveUTF8(StatusMessage, 'refund')")
    );
  });

  it('applies search to the trace page and its count', async () => {
    await getTraceSummaries(searchParams);
    expect(queries()).toHaveLength(2);
    queries().forEach((query) =>
      expect(query).toContain("positionCaseInsensitiveUTF8(StatusMessage, 'refund')")
    );
  });

  it('scans span content once per list read', async () => {
    const searchMatch = "positionCaseInsensitiveUTF8(StatusMessage, 'refund')";
    await getRequests(searchParams);
    const spanRead = queries()[1];
    // The search runs in the id page; the row read is bounded by time and ids
    // and re-checks it only after the id match, on the page's own rows.
    const [outer, rest] = spanRead.split('SELECT Timestamp, TraceId, SpanId');
    expect(outer).not.toContain(searchMatch);
    const [page, afterPage] = rest.split(/\n\t\t\)/);
    expect(page.split(searchMatch)).toHaveLength(2);
    expect(afterPage).toMatch(/^\s*AND \(/);

    (dataCollector as jest.Mock).mockClear();
    await getTraceSummaries(searchParams);
    expect(queries()[1].split(searchMatch)).toHaveLength(2);
  });

  it('does not apply search to the summary series', async () => {
    await getTraceSummarySeries(searchParams);
    expect(queries()[0]).not.toContain('positionCaseInsensitiveUTF8');
  });

  it.each([
    ['getRequests', getRequests],
    ['getTraceSummaries', getTraceSummaries],
  ])('%s returns the range error without querying', async (_name, read) => {
    const result = await read(wideSearchParams);
    expect(result.err).toContain('Narrow the time range');
    expect(dataCollector).not.toHaveBeenCalled();
  });
});

describe('getRequestViaSpanId', () => {
  it('queries by SpanId and returns record', async () => {
    (dataCollector as jest.Mock).mockResolvedValue({
      data: [{ SpanId: 'span-1', SpanName: 'test' }],
      err: null,
    });
    const result = await getRequestViaSpanId('span-1');
    const { query } = (dataCollector as jest.Mock).mock.calls[0][0];
    expect(query).toContain("SpanId='span-1'");
    expect(result.record).toEqual({ SpanId: 'span-1', SpanName: 'test' });
  });
});

describe('getRequestViaTraceId', () => {
  it('queries by TraceId and returns record', async () => {
    (dataCollector as jest.Mock).mockResolvedValue({
      data: [{ TraceId: 'trace-1' }],
      err: null,
    });
    const result = await getRequestViaTraceId('trace-1');
    expect(result.record).toEqual({ TraceId: 'trace-1' });
  });
});

describe('getHeirarchyViaSpanId', () => {
  it('returns error when span not found (traceId query returns empty)', async () => {
    (dataCollector as jest.Mock).mockResolvedValue({ data: [], err: null });
    const result = await getHeirarchyViaSpanId('span-1');
    expect(result.err).toBe('Span not found');
  });

  it('collapses duplicate span rows in the trace query and the tree', async () => {
    const rootSpan = { SpanId: 'root-span', ParentSpanId: '', TraceId: 't1' };
    const childSpan = { SpanId: 'child-span', ParentSpanId: 'root-span', TraceId: 't1' };

    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ TraceId: 't1' }], err: null })
      .mockResolvedValueOnce({ data: [rootSpan, childSpan, { ...childSpan }, { ...rootSpan }], err: null });

    const result = await getHeirarchyViaSpanId('child-span');
    const allSpansQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    expect(allSpansQuery).toMatch(
      /ORDER BY Timestamp ASC, length\(SpanAttributes\) DESC.*\s+LIMIT 1 BY TraceId, if\(empty\(SpanId\), toString\(generateUUIDv4\(\)\), SpanId\)\s+LIMIT 5000/
    );
    const record = result.record as any;
    expect(record.SpanId).toBe('root-span');
    expect(record.children.map((c: any) => c.SpanId)).toEqual(['child-span']);
  });

  it('collapses duplicate spans in coding-agent sessions', async () => {
    const tool = {
      SpanId: 'tool',
      ParentSpanId: 'root',
      TraceId: 't1',
      SpanName: 'coding_agent.tool.call',
      SpanAttributes: { 'coding_agent.session.id': 'chat-1' },
      Timestamp: 2,
    };
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({
        data: [{ TraceId: 't1', CodingSessionId: 'chat-1', CodingParentId: '' }],
        err: null,
      })
      .mockResolvedValueOnce({ data: [tool, { ...tool }], err: null });

    const result = await getHeirarchyViaSpanId('tool');
    const allSpansQuery = (dataCollector as jest.Mock).mock.calls[1][0].query as string;
    // Both halves of the union drop repeats before their window LIMIT.
    expect(allSpansQuery.match(/LIMIT 1 BY TraceId, if\(empty\(SpanId\)/g)).toHaveLength(2);
    expect((result.record as any).children.map((c: any) => c.SpanId)).toEqual(['tool']);
  });

  it('keeps the message-bearing copy of a coding-session span and merges a reply', async () => {
    const turn = {
      SpanId: 'turn',
      ParentSpanId: 'root',
      TraceId: 't1',
      SpanName: 'coding_agent.llm.turn',
      Timestamp: 2,
    };
    const empty = { ...turn, SpanAttributes: { 'coding_agent.session.id': 'chat-1' } };
    const prompt = {
      ...turn,
      SpanAttributes: { 'coding_agent.session.id': 'chat-1', 'gen_ai.input.messages': 'hi' },
    };
    const reply = { ...turn, SpanAttributes: { 'gen_ai.output.messages': 'hello' } };
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({
        data: [{ TraceId: 't1', CodingSessionId: 'chat-1', CodingParentId: '' }],
        err: null,
      })
      // The content-free copy arrives first; the reply is on a third copy.
      .mockResolvedValueOnce({ data: [empty, prompt, reply], err: null });

    const result = await getHeirarchyViaSpanId('turn');
    const children = (result.record as any).children;
    expect(children).toHaveLength(1);
    expect(children[0].SpanAttributes).toEqual({
      'coding_agent.session.id': 'chat-1',
      'gen_ai.input.messages': 'hi',
      'gen_ai.output.messages': 'hello',
    });
  });

  it('fetches all spans by traceId and builds hierarchy', async () => {
    const rootSpan = { SpanId: 'root-span', ParentSpanId: '', TraceId: 't1' };
    const childSpan = { SpanId: 'child-span', ParentSpanId: 'root-span', TraceId: 't1' };

    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ TraceId: 't1' }], err: null })   // step 1: get traceId
      .mockResolvedValueOnce({ data: [rootSpan, childSpan], err: null }); // step 2: get all spans

    const result = await getHeirarchyViaSpanId('child-span');
    expect(dataCollector).toHaveBeenCalledTimes(2);
    expect(result.err).toBeNull();
    expect(result.record).toBeDefined();
  });

  it('returns error when all-spans query fails', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ TraceId: 't1' }], err: null })
      .mockResolvedValueOnce({ data: [], err: 'DB error' });

    const result = await getHeirarchyViaSpanId('child-span');
    expect(dataCollector).toHaveBeenCalledTimes(2);
    expect(result.err).toBeTruthy();
  });

  it('returns error when trace id is missing from the span row', async () => {
    (dataCollector as jest.Mock).mockResolvedValueOnce({ data: [{}], err: null });

    const result = await getHeirarchyViaSpanId('span-1');

    expect(result).toEqual({ err: 'TraceId not found for span', record: {} });
  });

  it('returns error when hierarchy cannot be built', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ TraceId: 't1' }], err: null })
      .mockResolvedValueOnce({
        data: [{ SpanId: 'orphan', ParentSpanId: 'missing-parent', TraceId: 't1' }],
        err: null,
      });

    const result = await getHeirarchyViaSpanId('orphan');

    expect(result.err).toBeNull();
    expect(result.record).toMatchObject({
      SpanId: 'orphan',
      ParentSpanId: 'missing-parent',
      TraceId: 't1',
      children: [],
    });
  });

  it('unions spans across subagent sessions when source span is a subagent', async () => {
    // Source span belongs to subagent 'sub-1' whose parent chat is 'parent-1'.
    // Expectation: step 2 query unions trace + parent's session_id + any
    // subagent whose parent_id is 'parent-1' (resource OR span attr).
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({
        data: [{ TraceId: 't1', CodingSessionId: 'sub-1', CodingParentId: 'parent-1' }],
        err: null,
      })
      .mockResolvedValueOnce({
        data: [
          {
            SpanId: 'root',
            ParentSpanId: '',
            SpanName: 'coding_agent.session',
            SpanAttributes: { 'coding_agent.session.id': 'parent-1' },
            Timestamp: 1,
          },
          {
            SpanId: 'sub-tool',
            ParentSpanId: '',
            SpanName: 'coding_agent.tool.call',
            SpanAttributes: { 'coding_agent.session.id': 'sub-1' },
            Timestamp: 2,
          },
        ],
        err: null,
      });

    const result = await getHeirarchyViaSpanId('any-span-in-sub-1');
    expect(dataCollector).toHaveBeenCalledTimes(2);
    const [, secondCall] = (dataCollector as jest.Mock).mock.calls;
    const allSpansQuery = secondCall[0].query as string;
    expect(allSpansQuery).toContain("SpanAttributes['coding_agent.session.id'] = 'parent-1'");
    expect(allSpansQuery).toContain("ResourceAttributes['coding_agent.agent.parent_id'] = 'parent-1'");
    // Coding sessions take the newest window (DESC) and UNION prompt/response
    // turns so Chat view cannot lose user inputs outside a 5k ASC slice.
    expect(allSpansQuery).toContain('ORDER BY Timestamp DESC');
    expect(allSpansQuery).toContain("gen_ai.input.messages");
    expect(allSpansQuery).toContain('UNION DISTINCT');
    expect(result.err).toBeNull();
  });

  it('uses own session_id when no parent_id is set', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({
        data: [{ TraceId: 't1', CodingSessionId: 'top-chat', CodingParentId: '' }],
        err: null,
      })
      .mockResolvedValueOnce({
        data: [
          {
            SpanId: 'root',
            ParentSpanId: '',
            SpanName: 'coding_agent.session',
            SpanAttributes: { 'coding_agent.session.id': 'top-chat' },
            Timestamp: 1,
          },
        ],
        err: null,
      });

    await getHeirarchyViaSpanId('any-span-in-top-chat');
    const [, secondCall] = (dataCollector as jest.Mock).mock.calls;
    const allSpansQuery = secondCall[0].query as string;
    expect(allSpansQuery).toContain("SpanAttributes['coding_agent.session.id'] = 'top-chat'");
  });
});

describe('getRequestExist', () => {
  it('calls dataCollector with total count query', async () => {
    await getRequestExist();
    expect(dataCollector).toHaveBeenCalledTimes(1);
    const { query } = (dataCollector as jest.Mock).mock.calls[0][0];
    expect(query).toContain('total_requests');
    expect(query).toContain('otel_traces');
  });
});

describe('getAttributeKeys', () => {
  it('returns spanAttributeKeys and resourceAttributeKeys on success', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [{ key: 'gen_ai.system' }, { key: 'gen_ai.request.model' }], err: null })
      .mockResolvedValueOnce({ data: [{ key: 'service.name' }], err: null });

    const result = await getAttributeKeys(baseParams);
    expect(dataCollector).toHaveBeenCalledTimes(2);
    expect(result.spanAttributeKeys).toEqual(['gen_ai.system', 'gen_ai.request.model']);
    expect(result.resourceAttributeKeys).toEqual(['service.name']);
    expect(result.err).toBeNull();
  });

  it('returns empty arrays when data is null', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: null, err: null })
      .mockResolvedValueOnce({ data: null, err: null });

    const result = await getAttributeKeys(baseParams);
    expect(result.spanAttributeKeys).toEqual([]);
    expect(result.resourceAttributeKeys).toEqual([]);
  });

  it('propagates error from span query', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: null, err: 'span error' })
      .mockResolvedValueOnce({ data: [], err: null });

    const result = await getAttributeKeys(baseParams);
    expect(result.err).toBe('span error');
  });

  it('queries use DISTINCT arrayJoin(mapKeys(...))', async () => {
    (dataCollector as jest.Mock)
      .mockResolvedValueOnce({ data: [], err: null })
      .mockResolvedValueOnce({ data: [], err: null });

    await getAttributeKeys(baseParams);
    const [call1, call2] = (dataCollector as jest.Mock).mock.calls;
    expect(call1[0].query).toContain('SpanAttributes');
    expect(call2[0].query).toContain('ResourceAttributes');
  });
});
