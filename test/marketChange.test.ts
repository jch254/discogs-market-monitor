import { describe, expect, it } from 'vitest';
import {
  activeReference,
  advanceReference,
  detectChange,
  referenceSnapshot,
} from '../src/marketChange';

const nzd = (value: number) => ({ value, currency: 'NZD' });

describe('detectChange', () => {
  it('flags more copies for sale', () => {
    expect(
      detectChange(
        { numForSale: 2, lowestPrice: nzd(40) },
        { numForSale: 3, lowestPrice: nzd(40) },
      ),
    ).toEqual(['more_for_sale']);
  });

  it('flags a lower lowest price', () => {
    expect(
      detectChange(
        { numForSale: 3, lowestPrice: nzd(40) },
        { numForSale: 3, lowestPrice: nzd(35) },
      ),
    ).toEqual(['price_drop']);
  });

  it('flags both at once', () => {
    expect(
      detectChange(
        { numForSale: 1, lowestPrice: nzd(40) },
        { numForSale: 2, lowestPrice: nzd(30) },
      ),
    ).toEqual(['more_for_sale', 'price_drop']);
  });

  it('ignores fewer copies and higher prices', () => {
    expect(
      detectChange(
        { numForSale: 3, lowestPrice: nzd(40) },
        { numForSale: 2, lowestPrice: nzd(45) },
      ),
    ).toEqual([]);
  });

  it('treats the first copy going on sale as more for sale, not a price drop', () => {
    expect(
      detectChange(
        { numForSale: 0, lowestPrice: null },
        { numForSale: 1, lowestPrice: nzd(20) },
      ),
    ).toEqual(['more_for_sale']);
  });

  it('never compares prices across currencies', () => {
    expect(
      detectChange(
        { numForSale: 3, lowestPrice: nzd(40) },
        { numForSale: 3, lowestPrice: { value: 20, currency: 'USD' } },
      ),
    ).toEqual([]);
  });

  it('ignores price wobble below the threshold (exchange-rate movement)', () => {
    expect(
      detectChange(
        { numForSale: 33, lowestPrice: nzd(48.34) },
        { numForSale: 33, lowestPrice: nzd(48.08) },
      ),
    ).toEqual([]);
  });

  it('flags a drop of exactly the threshold', () => {
    expect(
      detectChange(
        { numForSale: 3, lowestPrice: nzd(100) },
        { numForSale: 3, lowestPrice: nzd(95) },
        0.05,
      ),
    ).toEqual(['price_drop']);
  });
});

describe('market reference', () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.parse('2026-12-15T00:00:00.000Z');

  it('seeds from the last snapshot when there is none stored', () => {
    expect(activeReference(undefined, { numForSale: 33, lowestPrice: nzd(48) }, now)).toEqual({
      peakNumForSale: 33,
      lowPrice: nzd(48),
      since: '2026-12-15T00:00:00.000Z',
    });
  });

  it('keeps a stored reference inside the window and resets it after', () => {
    const stored = {
      peakNumForSale: 34,
      lowPrice: nzd(45),
      since: new Date(now - 3 * day).toISOString(),
    };
    const last = { numForSale: 30, lowestPrice: nzd(50) };

    expect(activeReference(stored, last, now, 14 * day)).toBe(stored);
    expect(activeReference(stored, last, now, 2 * day)).toMatchObject({
      peakNumForSale: 30,
      lowPrice: nzd(50),
    });
  });

  it('does not alert when a sold copy is relisted', () => {
    // 34 for sale, one sells, another is listed: back to the peak, not past it.
    let reference = activeReference(undefined, { numForSale: 34, lowestPrice: nzd(48) }, now);

    reference = advanceReference(reference, { numForSale: 33, lowestPrice: nzd(48) });

    expect(
      detectChange(referenceSnapshot(reference), { numForSale: 34, lowestPrice: nzd(48) }),
    ).toEqual([]);
    expect(
      detectChange(referenceSnapshot(reference), { numForSale: 35, lowestPrice: nzd(48) }),
    ).toEqual(['more_for_sale']);
  });

  it('remembers the low price so a rate bounce does not alert twice', () => {
    let reference = activeReference(undefined, { numForSale: 5, lowestPrice: nzd(50) }, now);

    reference = advanceReference(reference, { numForSale: 5, lowestPrice: nzd(46) });
    reference = advanceReference(reference, { numForSale: 5, lowestPrice: nzd(49) });

    expect(reference.lowPrice).toEqual(nzd(46));
    expect(
      detectChange(referenceSnapshot(reference), { numForSale: 5, lowestPrice: nzd(45) }),
    ).toEqual([]);
  });

  it('replaces the low price when the currency changes', () => {
    const reference = advanceReference(
      { peakNumForSale: 2, lowPrice: nzd(40), since: '2026-12-01T00:00:00.000Z' },
      { numForSale: 2, lowestPrice: { value: 30, currency: 'USD' } },
    );

    expect(reference.lowPrice).toEqual({ value: 30, currency: 'USD' });
  });
});
