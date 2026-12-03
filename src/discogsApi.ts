import { logEvent } from './log';
import { sleep, withRetry } from './throttle';

// Minimal client for the official Discogs API (https://api.discogs.com).
//
// The monitor only needs two read-only endpoints:
//   GET /users/{username}/wants         - the wantlist, 100 releases per page
//   GET /marketplace/stats/{release_id} - num_for_sale + lowest_price
//
// Rate limits: Discogs allows 60 authenticated requests per minute (moving
// window) and reports the budget on every response via
// X-Discogs-Ratelimit / X-Discogs-Ratelimit-Remaining. Requests are paced to
// at most one every DISCOGS_THROTTLE_MS, slowed further when the remaining
// budget runs low, and 429s are retried with backoff. 401/403/404 are never
// retried: a retry won't change the answer.

const API_BASE = 'https://api.discogs.com';
const USER_AGENT = 'DiscogsMarketMonitor/2.0 +https://discogs.603.nz';

// ~55 requests/minute: just under the 60/min authenticated limit.
export const THROTTLE_MS = Number(process.env.DISCOGS_THROTTLE_MS) || 1100;

// When the remaining budget in the current window falls to this many requests,
// pause so concurrent runs sharing a token or IP don't tip into 429s.
const LOW_REMAINING_THRESHOLD = 5;
const LOW_REMAINING_PAUSE_MS = 10000;

const REQUEST_TIMEOUT_MS = 15000;

const RATE_LIMIT_RETRIES = 4;
const SERVER_ERROR_RETRIES = 2;

export class DiscogsApiError extends Error {
  public readonly status: number;

  constructor(status: number, path: string) {
    // Path only: never the token or response body.
    super(`Discogs API ${status} for ${path}`);
    Object.setPrototypeOf(this, DiscogsApiError.prototype);
    this.name = 'DiscogsApiError';
    this.status = status;
  }
}

// Raised when 429s persist after in-process backoff. Step Functions retries
// this error (and only this Discogs error) after a longer pause.
export class DiscogsRateLimitedError extends Error {
  constructor(path: string) {
    super(`Discogs API rate limit still exceeded for ${path}`);
    Object.setPrototypeOf(this, DiscogsRateLimitedError.prototype);
    this.name = 'DiscogsRateLimited';
  }
}

export const isNotRetryableStatus = (status: number) =>
  status === 401 || status === 403 || status === 404;

let lastRequestAt = 0;
let pauseUntil = 0;

// Test hook: module-level pacing state survives between calls by design (one
// warm Lambda container paces all its requests), so tests reset it.
export const resetPacing = () => {
  lastRequestAt = 0;
  pauseUntil = 0;
};

const waitForTurn = async () => {
  const now = Date.now();
  const readyAt = Math.max(lastRequestAt + THROTTLE_MS, pauseUntil);

  if (readyAt > now) {
    await sleep(readyAt - now);
  }

  lastRequestAt = Date.now();
};

const noteRateLimitHeaders = (headers: Headers, path: string) => {
  const remaining = Number(headers.get('x-discogs-ratelimit-remaining'));

  if (
    headers.has('x-discogs-ratelimit-remaining') &&
    Number.isFinite(remaining) &&
    remaining <= LOW_REMAINING_THRESHOLD
  ) {
    pauseUntil = Date.now() + LOW_REMAINING_PAUSE_MS;

    logEvent('discogs_ratelimit_low', {
      path,
      remaining,
      pauseMs: LOW_REMAINING_PAUSE_MS,
    });
  }
};

const requestOnce = async <T>(path: string, token?: string): Promise<T> => {
  await waitForTurn();

  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'application/vnd.discogs.v2.discogs+json',
  };

  if (token) {
    headers.Authorization = `Discogs token=${token}`;
  }

  const response = await fetch(`${API_BASE}${path}`, {
    headers,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  noteRateLimitHeaders(response.headers, path);

  if (!response.ok) {
    // Drain the body so the connection can be reused.
    await response.text().catch(() => undefined);
    throw new DiscogsApiError(response.status, path);
  }

  return (await response.json()) as T;
};

const isRetryable = (error: any) => {
  if (error instanceof DiscogsApiError) {
    return error.status === 429 || error.status >= 500;
  }

  // Network failures and request timeouts.
  return error?.name === 'TimeoutError' || error?.name === 'TypeError';
};

export const discogsGet = async <T>(path: string, token?: string): Promise<T> => {
  let rateLimitAttempts = 0;
  let otherAttempts = 0;

  try {
    return await withRetry(() => requestOnce<T>(path, token), {
      label: path,
      maxRetries: RATE_LIMIT_RETRIES + SERVER_ERROR_RETRIES,
      baseDelayMs: 2000,
      maxDelayMs: 20000,
      shouldRetry: (error: any) => {
        if (!isRetryable(error)) {
          return false;
        }

        if (error instanceof DiscogsApiError && error.status === 429) {
          rateLimitAttempts += 1;
          return rateLimitAttempts <= RATE_LIMIT_RETRIES;
        }

        otherAttempts += 1;
        return otherAttempts <= SERVER_ERROR_RETRIES;
      },
    });
  } catch (error: any) {
    if (error instanceof DiscogsApiError && error.status === 429) {
      throw new DiscogsRateLimitedError(path);
    }

    throw error;
  }
};

export interface WantlistRelease {
  id: number;
  title: string;
  thumbnail?: string;
}

interface WantsResponse {
  pagination: { page: number; pages: number; items: number };
  wants: {
    id: number;
    basic_information: {
      id: number;
      title: string;
      thumb?: string;
      artists?: { name: string }[];
    };
  }[];
}

export const WANTLIST_PAGE_SIZE = 100;

export const getWantlistPage = async (
  username: string,
  page: number,
  token?: string,
): Promise<{ pages: number; items: number; releases: WantlistRelease[] }> => {
  const data = await discogsGet<WantsResponse>(
    `/users/${encodeURIComponent(username)}/wants?page=${page}&per_page=${WANTLIST_PAGE_SIZE}`,
    token,
  );

  return {
    pages: data.pagination.pages,
    items: data.pagination.items,
    releases: data.wants.map((want) => {
      const info = want.basic_information;
      const artists = (info.artists ?? []).map(artist => artist.name).join(', ');

      return {
        id: info.id,
        title: artists ? `${artists} - ${info.title}` : info.title,
        thumbnail: info.thumb || undefined,
      };
    }),
  };
};

export interface Price {
  value: number;
  currency: string;
}

export interface MarketplaceStats {
  numForSale: number;
  lowestPrice: Price | null;
  blockedFromSale: boolean;
}

interface StatsResponse {
  num_for_sale?: number | null;
  lowest_price?: { value: number; currency: string } | null;
  blocked_from_sale?: boolean;
}

export const getMarketplaceStats = async (
  releaseId: number,
  token?: string,
): Promise<MarketplaceStats> => {
  const data = await discogsGet<StatsResponse>(
    `/marketplace/stats/${releaseId}`,
    token,
  );

  return {
    numForSale: data.num_for_sale ?? 0,
    lowestPrice:
      data.lowest_price && typeof data.lowest_price.value === 'number'
        ? { value: data.lowest_price.value, currency: data.lowest_price.currency }
        : null,
    blockedFromSale: Boolean(data.blocked_from_sale),
  };
};
