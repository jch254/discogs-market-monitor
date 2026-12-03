import { describe, expect, it } from 'vitest';
import { detectChange } from '../src/marketChange';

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
});
