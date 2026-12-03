import { Price } from './discogsApi';

// Pure change detection between two marketplace snapshots of one release.
//
// A release is worth alerting on when more copies are for sale than before, or
// the lowest price dropped. Prices are only compared within one currency:
// Discogs reports lowest_price in the token owner's currency, so a currency
// switch is a new baseline, not a price change.

export interface MarketSnapshot {
  numForSale: number;
  lowestPrice: Price | null;
}

export type AlertReason = 'more_for_sale' | 'price_drop';

export const detectChange = (
  previous: MarketSnapshot,
  current: MarketSnapshot,
): AlertReason[] => {
  const reasons: AlertReason[] = [];

  if (current.numForSale > previous.numForSale) {
    reasons.push('more_for_sale');
  }

  if (
    previous.lowestPrice &&
    current.lowestPrice &&
    previous.lowestPrice.currency === current.lowestPrice.currency &&
    current.lowestPrice.value < previous.lowestPrice.value
  ) {
    reasons.push('price_drop');
  }

  return reasons;
};
