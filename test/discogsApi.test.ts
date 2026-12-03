import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMarketplaceStats,
  getWantlistPage,
  resetPacing,
  DiscogsApiError,
} from '../src/discogsApi';

const fetchMock = vi.fn();

const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  resetPacing();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Runs a promise to completion while fake timers drive pacing and backoff.
const settle = async <T>(promise: Promise<T>): Promise<T> => {
  const result = promise.then(
    value => ({ value }),
    error => ({ error }),
  );
  await vi.runAllTimersAsync();
  const outcome: any = await result;

  if ('error' in outcome) {
    throw outcome.error;
  }

  return outcome.value;
};

describe('getMarketplaceStats', () => {
  it('maps num_for_sale and lowest_price, sending the token and a User-Agent', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        num_for_sale: 11,
        lowest_price: { value: 156.4, currency: 'NZD' },
        blocked_from_sale: false,
      }),
    );

    await expect(settle(getMarketplaceStats(9735818, 'tok'))).resolves.toEqual({
      numForSale: 11,
      lowestPrice: { value: 156.4, currency: 'NZD' },
      blockedFromSale: false,
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.discogs.com/marketplace/stats/9735818');
    expect(init.headers.Authorization).toBe('Discogs token=tok');
    expect(init.headers['User-Agent']).toMatch(/DiscogsMarketMonitor/);
  });

  it('treats a missing lowest_price as nothing for sale', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { num_for_sale: 0, lowest_price: null }),
    );

    await expect(settle(getMarketplaceStats(1, 'tok'))).resolves.toMatchObject({
      numForSale: 0,
      lowestPrice: null,
    });
  });

  it.each([403, 404])('fails fast on %i without retrying', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse(status, { message: 'nope' }));

    const error = await settle(getMarketplaceStats(1, 'tok')).catch(e => e);

    expect(error).toBeInstanceOf(DiscogsApiError);
    expect(error.status).toBe(status);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries 429 with backoff and succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(429, {}))
      .mockResolvedValueOnce(jsonResponse(200, { num_for_sale: 2 }));

    await expect(settle(getMarketplaceStats(1, 'tok'))).resolves.toMatchObject({
      numForSale: 2,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('raises DiscogsRateLimited when 429s persist', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(429, {}));

    const error = await settle(getMarketplaceStats(1, 'tok')).catch(e => e);

    expect(error.name).toBe('DiscogsRateLimited');
    // 1 attempt + 4 rate-limit retries.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('retries a 5xx at most twice', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(502, {}));

    const error = await settle(getMarketplaceStats(1, 'tok')).catch(e => e);

    expect(error).toBeInstanceOf(DiscogsApiError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('paces requests and pauses when the rate-limit budget runs low', async () => {
    const times: number[] = [];

    fetchMock.mockImplementation(async () => {
      times.push(Date.now());

      return jsonResponse(
        200,
        { num_for_sale: 1 },
        { 'x-discogs-ratelimit-remaining': times.length === 1 ? '3' : '50' },
      );
    });

    await settle(
      (async () => {
        await getMarketplaceStats(1, 'tok');
        await getMarketplaceStats(2, 'tok');
        await getMarketplaceStats(3, 'tok');
      })(),
    );

    // Low remaining after the first call: pause ~10s before the second.
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(10000);
    // Normal pacing afterwards.
    expect(times[2] - times[1]).toBeGreaterThanOrEqual(1100);
    expect(times[2] - times[1]).toBeLessThan(10000);
  });
});

describe('getWantlistPage', () => {
  it('maps wants to release id, "Artist - Title" and thumbnail', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        pagination: { page: 1, pages: 3, items: 250 },
        wants: [
          {
            id: 14756037,
            basic_information: {
              id: 14756037,
              title: 'Texas Sun',
              thumb: 'https://i.discogs.com/thumb.jpg',
              artists: [{ name: 'Khruangbin' }, { name: 'Leon Bridges' }],
            },
          },
        ],
      }),
    );

    await expect(settle(getWantlistPage('jordy', 1, 'tok'))).resolves.toEqual({
      pages: 3,
      items: 250,
      releases: [
        {
          id: 14756037,
          title: 'Khruangbin, Leon Bridges - Texas Sun',
          thumbnail: 'https://i.discogs.com/thumb.jpg',
        },
      ],
    });

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.discogs.com/users/jordy/wants?page=1&per_page=100',
    );
  });
});
