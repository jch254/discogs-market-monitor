import { Context } from 'aws-lambda';
import {
  getMarketplaceStats,
  getWantlistPage,
  isNotRetryableStatus,
  DiscogsApiError,
  WantlistRelease,
} from './discogsApi';
import { MonitorRunState, RunTotals } from './interfaces';
import { logEvent } from './log';
import {
  activeReference,
  advanceReference,
  referenceSnapshot,
  MarketReference,
} from './marketChange';
import { recordChange } from './priceAlertRepository';
import {
  getReleaseStats,
  hasBaseline,
  putReleaseStats,
  wasCheckedRecently,
} from './releaseStatsRepository';

// The one worker step of the workflow. Walks the user's wantlist page by page
// and, for each release, compares GET /marketplace/stats/{id} with the stored
// snapshot, recording an alert when more copies are for sale or the lowest
// price dropped.
//
// A big wantlist takes longer than one Lambda invocation at Discogs' 60/min
// limit (about 1.1 s per release), so the handler works until its time budget
// runs low and returns a cursor; the state machine loops back here until
// `done`. Each chunk is retry-safe: snapshots are written per release and
// recently-checked releases are skipped, so a retried chunk only spends API
// budget on releases it hadn't reached.
//
// Error policy (no retries for answers that won't change):
// - wantlist 401/403/404: the whole run fails immediately (bad token, private
//   or missing wantlist). Step Functions does not retry it.
// - release stats 404/403: that release is skipped and counted.
// - persistent 429: DiscogsRateLimited propagates; Step Functions retries the
//   chunk after a pause.
// - 5xx/timeouts after in-process retries: that release is skipped and counted.

// Stop starting new requests once less than this much invocation time is left.
// Covers one request plus worst-case 429 backoff and the DynamoDB writes.
const TIME_RESERVE_MS = Number(process.env.CHUNK_TIME_RESERVE_MS) || 120000;

const emptyTotals = (): RunTotals => ({
  wantlistItems: 0,
  checked: 0,
  skippedRecent: 0,
  baselined: 0,
  alerts: 0,
  notFound: 0,
  failed: 0,
  chunks: 0,
});

export class WantlistAccessError extends Error {
  constructor(status: number) {
    super(`Discogs wantlist not readable (HTTP ${status})`);
    Object.setPrototypeOf(this, WantlistAccessError.prototype);
    this.name = 'WantlistAccessError';
  }
}

const resolveToken = (event: MonitorRunState) =>
  event.discogsToken || process.env.DISCOGS_USER_TOKEN || undefined;

type ReleaseOutcome = 'checked' | 'skippedRecent' | 'baselined' | 'alert' | 'notFound' | 'failed';

const checkRelease = async (
  userId: string,
  release: WantlistRelease,
  token: string | undefined,
): Promise<ReleaseOutcome> => {
  const stored = await getReleaseStats(userId, release.id);

  if (wasCheckedRecently(stored)) {
    return 'skippedRecent';
  }

  let current;

  try {
    current = await getMarketplaceStats(release.id, token);
  } catch (error: any) {
    if (error instanceof DiscogsApiError) {
      logEvent('release_stats_failed', {
        userId,
        releaseId: release.id,
        status: error.status,
      });

      return error.status === 404 ? 'notFound' : 'failed';
    }

    if (error?.name === 'DiscogsRateLimited') {
      throw error;
    }

    logEvent('release_stats_failed', {
      userId,
      releaseId: release.id,
      reason: String(error?.message ?? error).slice(0, 200),
    });

    return 'failed';
  }

  const snapshot = {
    numForSale: current.numForSale,
    lowestPrice: current.lowestPrice,
  };

  let outcome: ReleaseOutcome = 'baselined';
  let reference: MarketReference;

  if (hasBaseline(stored)) {
    // Compare against the recent peak count and low price, not the last
    // snapshot, so listing churn and exchange-rate wobble don't alert.
    const active = activeReference(stored.reference, {
      numForSale: stored.numForSale,
      lowestPrice: stored.lowestPrice ?? null,
    });

    reference = advanceReference(active, snapshot);

    const reasons = await recordChange({
      userId,
      releaseId: release.id,
      title: release.title,
      thumbnail: release.thumbnail,
      previous: referenceSnapshot(active),
      current: snapshot,
    });

    outcome = reasons.length > 0 ? 'alert' : 'checked';

    if (reasons.length > 0) {
      logEvent('release_alert_recorded', {
        userId,
        releaseId: release.id,
        reasons: reasons.join(','),
        numForSale: current.numForSale,
      });
    }
  } else {
    reference = activeReference(undefined, snapshot);
  }

  // Snapshot last: if anything above throws, the next attempt re-compares
  // against the same baseline.
  await putReleaseStats({ userId, releaseId: release.id, ...snapshot, reference });

  return outcome;
};

export async function handler(
  event: MonitorRunState,
  context: Context,
): Promise<MonitorRunState> {
  const { username } = event;
  const token = resolveToken(event);
  const totals = { ...emptyTotals(), ...event.totals };
  let { page, offset } = event.cursor ?? { page: 1, offset: 0 };

  totals.chunks += 1;

  const hasTime = () =>
    !context?.getRemainingTimeInMillis ||
    context.getRemainingTimeInMillis() > TIME_RESERVE_MS;

  logEvent('check_chunk_started', {
    userId: username,
    page,
    offset,
    chunk: totals.chunks,
    lambdaRequestId: context?.awsRequestId,
  });

  let done = false;

  while (hasTime()) {
    let wantlist;

    try {
      wantlist = await getWantlistPage(username, page, token);
    } catch (error: any) {
      if (error instanceof DiscogsApiError && isNotRetryableStatus(error.status)) {
        logEvent('wantlist_unreadable', { userId: username, status: error.status });
        throw new WantlistAccessError(error.status);
      }

      throw error;
    }

    totals.wantlistItems = wantlist.items;

    while (offset < wantlist.releases.length && hasTime()) {
      const outcome = await checkRelease(username, wantlist.releases[offset], token);

      totals[outcome === 'alert' ? 'alerts' : outcome] += 1;

      if (outcome === 'alert') {
        totals.checked += 1;
      }

      offset += 1;
    }

    if (offset < wantlist.releases.length) {
      break;
    }

    if (page >= wantlist.pages) {
      done = true;
      break;
    }

    page += 1;
    offset = 0;
  }

  logEvent(done ? 'check_run_completed' : 'check_chunk_paused', {
    userId: username,
    page,
    offset,
    ...totals,
    lambdaRequestId: context?.awsRequestId,
  });

  return {
    username,
    destinationEmail: event.destinationEmail,
    discogsToken: event.discogsToken,
    cursor: { page, offset },
    totals,
    done,
  };
}
