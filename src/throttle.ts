// Retry helpers for external API calls. Pacing itself lives in discogsApi.ts
// (one request per THROTTLE_MS per container, honouring Discogs' rate-limit
// headers); this module only provides sleep and jittered exponential backoff.

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export const isRateLimitError = (error: any): boolean =>
  error?.statusCode === 429 ||
  error?.status === 429 ||
  (typeof error?.message === 'string' && error.message.includes('429'));

interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  label?: string;
  // Which errors to retry. Defaults to rate-limit (429) errors only; callers
  // can widen this (e.g. the Discogs client also retries 5xx and timeouts).
  // Non-matching errors propagate immediately.
  shouldRetry?: (error: any) => boolean;
  // Observability hook invoked just before each backoff sleep.
  onRetryScheduled?: (info: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    error: any;
  }) => void;
}

// Retries `fn` when it fails with a retryable error (per `shouldRetry`), using
// exponential backoff with jitter.
export const withRetry = async <T>(
  fn: () => Promise<T>,
  {
    maxRetries = 5,
    baseDelayMs = 1000,
    maxDelayMs = 30000,
    label = 'discogs request',
    shouldRetry = isRateLimitError,
    onRetryScheduled,
  }: RetryOptions = {},
): Promise<T> => {
  let attempt = 0;

  while (true) {
    try {
      return await fn();
    } catch (error: any) {
      if (!shouldRetry(error) || attempt >= maxRetries) {
        throw error;
      }

      // Jitter is bounded: delay never exceeds 1.5 * maxDelayMs.
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
      const jitter = Math.random() * backoff * 0.5;
      const delayMs = Math.round(backoff + jitter);

      attempt += 1;

      if (onRetryScheduled) {
        onRetryScheduled({ attempt, maxRetries, delayMs, error });
      }

      console.log('RETRYABLE DISCOGS ERROR, BACKING OFF BEFORE RETRY', {
        label,
        attempt,
        maxRetries,
        delayMs,
        message: error?.message,
      });

      await sleep(delayMs);
    }
  }
};
