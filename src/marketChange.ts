import { Price } from './discogsApi';

// Pure change detection between marketplace snapshots of one release.
//
// A release is worth alerting on when more copies are for sale than recently
// seen, or the lowest price fell meaningfully below the recent low. Prices are
// only compared within one currency: Discogs reports lowest_price in the token
// owner's currency, so a currency switch is a new baseline, not a price change.
//
// Two sources of noise shape the rules:
// - Listing churn. A copy sells (34 -> 33) and another is listed (33 -> 34).
//   Comparing against the last snapshot turns that into an alert, so the count
//   is compared against the recent peak instead.
// - Exchange rates. lowest_price is converted to the owner's currency, so it
//   moves every time the rate does, with no listing changing. A drop only
//   counts when it clears MIN_PRICE_DROP_RATIO below the recent low.

export interface MarketSnapshot {
  numForSale: number;
  lowestPrice: Price | null;
}

export type AlertReason = 'more_for_sale' | 'price_drop';

// A drop must be at least this fraction of the reference price (0.05 = 5%).
export const MIN_PRICE_DROP_RATIO =
  Number(process.env.MIN_PRICE_DROP_RATIO) || 0.05;

// How long a peak count or low price is remembered before the reference
// resets to the latest snapshot.
export const REFERENCE_WINDOW_MS =
  Number(process.env.REFERENCE_WINDOW_MS) || 14 * 24 * 60 * 60 * 1000;

// The recent extremes a new snapshot is compared against: the highest count
// and the lowest price seen since `since`.
export interface MarketReference {
  peakNumForSale: number;
  lowPrice: Price | null;
  since: string;
}

export const detectChange = (
  previous: MarketSnapshot,
  current: MarketSnapshot,
  minPriceDropRatio = MIN_PRICE_DROP_RATIO,
): AlertReason[] => {
  const reasons: AlertReason[] = [];

  if (current.numForSale > previous.numForSale) {
    reasons.push('more_for_sale');
  }

  if (
    previous.lowestPrice &&
    current.lowestPrice &&
    previous.lowestPrice.currency === current.lowestPrice.currency &&
    current.lowestPrice.value <=
      previous.lowestPrice.value * (1 - minPriceDropRatio)
  ) {
    reasons.push('price_drop');
  }

  return reasons;
};

// The reference to compare against: the stored one while it is inside the
// window, otherwise a fresh one seeded from the last snapshot (which is also
// how rows written before references existed start out).
export const activeReference = (
  stored: MarketReference | undefined,
  lastSnapshot: MarketSnapshot,
  now = Date.now(),
  windowMs = REFERENCE_WINDOW_MS,
): MarketReference => {
  if (stored && now - new Date(stored.since).getTime() < windowMs) {
    return stored;
  }

  return {
    peakNumForSale: lastSnapshot.numForSale,
    lowPrice: lastSnapshot.lowestPrice,
    since: new Date(now).toISOString(),
  };
};

export const referenceSnapshot = (reference: MarketReference): MarketSnapshot => ({
  numForSale: reference.peakNumForSale,
  lowestPrice: reference.lowPrice,
});

// Folds a new snapshot into the reference: raise the peak, lower the low. A
// price in a different currency replaces the low outright.
export const advanceReference = (
  reference: MarketReference,
  current: MarketSnapshot,
): MarketReference => {
  let lowPrice = reference.lowPrice;

  if (current.lowestPrice) {
    if (
      !lowPrice ||
      lowPrice.currency !== current.lowestPrice.currency ||
      current.lowestPrice.value < lowPrice.value
    ) {
      lowPrice = current.lowestPrice;
    }
  }

  return {
    peakNumForSale: Math.max(reference.peakNumForSale, current.numForSale),
    lowPrice,
    since: reference.since,
  };
};
