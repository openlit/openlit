import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import OpenLitHelper from '../helpers';

const pricing = { chat: { 'my-model': { promptPrice: 1, completionPrice: 2 } } };

describe('OpenLitHelper.fetchPricingInfo', () => {
  let dir: string;
  let file: string;
  let fetchMock: jest.SpyInstance;
  let errorLog: jest.SpyInstance;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'openlit-pricing-'));
    file = join(dir, 'pricing.json');
    writeFileSync(file, JSON.stringify(pricing));
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify(pricing)));
    errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true });
  });

  it('reads a file path', async () => {
    expect(await OpenLitHelper.fetchPricingInfo(file)).toEqual(pricing);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a JSON string', `\n${JSON.stringify(pricing)}`],
    ['an object', pricing],
  ])('accepts %s', async (_name, value) => {
    expect(await OpenLitHelper.fetchPricingInfo(value)).toEqual(pricing);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches a URL', async () => {
    const url = 'https://example.com/pricing.json';
    expect(await OpenLitHelper.fetchPricingInfo(url)).toEqual(pricing);
    expect(fetchMock).toHaveBeenCalledWith(url);
  });

  it('logs invalid JSON from a URL', async () => {
    fetchMock.mockResolvedValue(new Response('not json'));
    expect(await OpenLitHelper.fetchPricingInfo('https://example.com/pricing.json')).toEqual({});
    expect(errorLog).toHaveBeenCalled();
  });

  it.each(['C:\\missing\\pricing.json', 'c:/missing/pricing.json', 'C:missing.json'])(
    'treats the Windows path %s as a file and logs that it cannot be read',
    async (path) => {
      expect(await OpenLitHelper.fetchPricingInfo(path)).toEqual({});
      expect(fetchMock).not.toHaveBeenCalled();
      expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('ENOENT'));
    }
  );
});
