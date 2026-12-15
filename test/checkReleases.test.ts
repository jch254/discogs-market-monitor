import { Context } from 'aws-lambda';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handler, WantlistAccessError } from '../src/checkReleases';
import {
  getMarketplaceStats,
  getWantlistPage,
  DiscogsApiError,
  DiscogsRateLimitedError,
} from '../src/discogsApi';
import { recordChange } from '../src/priceAlertRepository';
import { getReleaseStats, putReleaseStats } from '../src/releaseStatsRepository';

vi.mock('../src/discogsApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/discogsApi')>();

  return {
    ...actual,
    getWantlistPage: vi.fn(),
    getMarketplaceStats: vi.fn(),
  };
});

vi.mock('../src/priceAlertRepository', () => ({
  recordChange: vi.fn(async () => []),
}));

vi.mock('../src/releaseStatsRepository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/releaseStatsRepository')>();

  return {
    ...actual,
    getReleaseStats: vi.fn(async () => undefined),
    putReleaseStats: vi.fn(async () => undefined),
  };
});

const mockedWantlist = vi.mocked(getWantlistPage);
const mockedStats = vi.mocked(getMarketplaceStats);
const mockedRecordChange = vi.mocked(recordChange);
const mockedGetStats = vi.mocked(getReleaseStats);
const mockedPutStats = vi.mocked(putReleaseStats);

const release = (id: number) => ({ id, title: `Artist - Release ${id}` });

const contextWithTime = (remainingMs: () => number) =>
  ({
    awsRequestId: 'req-1',
    getRemainingTimeInMillis: remainingMs,
  }) as unknown as Context;

const plentyOfTime = contextWithTime(() => 800000);

const input = {
  username: 'jordy',
  destinationEmail: 'private-address@example.com',
};

beforeEach(() => {
  vi.resetAllMocks();
  mockedGetStats.mockResolvedValue(undefined);
  mockedPutStats.mockResolvedValue(undefined);
  mockedRecordChange.mockResolvedValue([]);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  mockedStats.mockResolvedValue({
    numForSale: 3,
    lowestPrice: { value: 40, currency: 'NZD' },
    blockedFromSale: false,
  });
});

describe('checkReleases handler', () => {
  it('walks every wantlist page and baselines releases seen for the first time', async () => {
    mockedWantlist
      .mockResolvedValueOnce({ pages: 2, items: 3, releases: [release(1), release(2)] })
      .mockResolvedValueOnce({ pages: 2, items: 3, releases: [release(3)] });

    const result = await handler(input, plentyOfTime);

    expect(result.done).toBe(true);
    expect(result.totals).toMatchObject({ baselined: 3, alerts: 0, chunks: 1 });
    expect(mockedRecordChange).not.toHaveBeenCalled();
    expect(mockedPutStats).toHaveBeenCalledTimes(3);
    // The run state never carries the wantlist itself.
    expect(JSON.stringify(result).length).toBeLessThan(1000);
  });

  it('compares against the stored snapshot and counts alerts', async () => {
    mockedWantlist.mockResolvedValue({ pages: 1, items: 1, releases: [release(1)] });
    mockedGetStats.mockResolvedValue({
      userId: 'jordy',
      releaseId: '1',
      numForSale: 2,
      lowestPrice: { value: 40, currency: 'NZD' },
      lastCheckedAt: '2020-01-01T00:00:00.000Z',
    });
    mockedRecordChange.mockResolvedValue(['more_for_sale']);

    const result = await handler(input, plentyOfTime);

    expect(mockedRecordChange).toHaveBeenCalledWith(
      expect.objectContaining({
        releaseId: 1,
        previous: { numForSale: 2, lowestPrice: { value: 40, currency: 'NZD' } },
        current: { numForSale: 3, lowestPrice: { value: 40, currency: 'NZD' } },
      }),
    );
    expect(result.totals).toMatchObject({ alerts: 1, checked: 1 });
  });

  it('compares against the recent peak and low price and stores the advanced reference', async () => {
    mockedWantlist.mockResolvedValue({ pages: 1, items: 1, releases: [release(1)] });
    mockedGetStats.mockResolvedValue({
      userId: 'jordy',
      releaseId: '1',
      numForSale: 2,
      lowestPrice: { value: 45, currency: 'NZD' },
      reference: {
        peakNumForSale: 4,
        lowPrice: { value: 38, currency: 'NZD' },
        since: new Date().toISOString(),
      },
      lastCheckedAt: '2020-01-01T00:00:00.000Z',
    });

    await handler(input, plentyOfTime);

    expect(mockedRecordChange).toHaveBeenCalledWith(
      expect.objectContaining({
        previous: { numForSale: 4, lowestPrice: { value: 38, currency: 'NZD' } },
      }),
    );
    expect(mockedPutStats).toHaveBeenCalledWith(
      expect.objectContaining({
        numForSale: 3,
        reference: expect.objectContaining({
          peakNumForSale: 4,
          lowPrice: { value: 38, currency: 'NZD' },
        }),
      }),
    );
  });

  it('skips releases checked recently without calling the API', async () => {
    mockedWantlist.mockResolvedValue({ pages: 1, items: 1, releases: [release(1)] });
    mockedGetStats.mockResolvedValue({
      userId: 'jordy',
      releaseId: '1',
      numForSale: 2,
      lowestPrice: null,
      lastCheckedAt: new Date().toISOString(),
    });

    const result = await handler(input, plentyOfTime);

    expect(mockedStats).not.toHaveBeenCalled();
    expect(result.totals).toMatchObject({ skippedRecent: 1 });
  });

  it('skips 404/403 releases without failing the run or writing a snapshot', async () => {
    mockedWantlist.mockResolvedValue({
      pages: 1,
      items: 3,
      releases: [release(1), release(2), release(3)],
    });
    mockedStats
      .mockRejectedValueOnce(new DiscogsApiError(404, '/marketplace/stats/1'))
      .mockRejectedValueOnce(new DiscogsApiError(403, '/marketplace/stats/2'));

    const result = await handler(input, plentyOfTime);

    expect(result.done).toBe(true);
    expect(result.totals).toMatchObject({ notFound: 1, failed: 1, baselined: 1 });
    expect(mockedPutStats).toHaveBeenCalledTimes(1);
  });

  it('fails the run fast when the wantlist itself is unreadable', async () => {
    mockedWantlist.mockRejectedValue(new DiscogsApiError(403, '/users/jordy/wants'));

    const error = await handler(input, plentyOfTime).catch(e => e);

    expect(error).toBeInstanceOf(WantlistAccessError);
    expect(error.name).toBe('WantlistAccessError');
  });

  it('propagates persistent rate limiting for the Step Functions retry', async () => {
    mockedWantlist.mockResolvedValue({ pages: 1, items: 1, releases: [release(1)] });
    mockedStats.mockRejectedValue(new DiscogsRateLimitedError('/marketplace/stats/1'));

    const error = await handler(input, plentyOfTime).catch(e => e);

    expect(error.name).toBe('DiscogsRateLimited');
  });

  it('pauses with a cursor when the time budget runs low, then resumes there', async () => {
    let remaining = 800000;
    const context = contextWithTime(() => remaining);

    mockedWantlist.mockResolvedValue({
      pages: 2,
      items: 6,
      releases: [release(1), release(2), release(3)],
    });
    mockedStats.mockImplementation(async () => {
      remaining -= 300000;

      return { numForSale: 1, lowestPrice: null, blockedFromSale: false };
    });

    const first = await handler(input, context);

    // 800k -> 500k -> 200k -> (100k < reserve): stops after 3 releases, page 1 done.
    expect(first.done).toBe(false);
    expect(first.cursor).toEqual({ page: 2, offset: 0 });

    remaining = 800000;
    const second = await handler(first, context);

    expect(second.done).toBe(true);
    expect(mockedWantlist).toHaveBeenLastCalledWith('jordy', 2, undefined);
    expect(second.totals).toMatchObject({ baselined: 6, chunks: 2 });
  });

  it('prefers the monitor token over the shared service token', async () => {
    mockedWantlist.mockResolvedValue({ pages: 1, items: 0, releases: [] });

    await handler({ ...input, discogsToken: 'user-token' }, plentyOfTime);

    expect(mockedWantlist).toHaveBeenCalledWith('jordy', 1, 'user-token');
  });
});
