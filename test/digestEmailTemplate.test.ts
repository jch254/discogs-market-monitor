import { describe, expect, it } from 'vitest';
import {
  buildDigestHtml,
  buildDigestText,
  rankAlerts,
  sellPageUrl,
  MAX_DIGEST_RELEASES,
  DigestAlert,
} from '../src/digestEmailTemplate';

const alert: DigestAlert = {
  releaseId: 14756037,
  title: 'Khruangbin & Leon Bridges - Texas Sun',
  thumbnail: 'https://i.discogs.com/thumb.jpg',
  previous: { numForSale: 2, lowestPrice: { value: 45, currency: 'NZD' } },
  current: { numForSale: 4, lowestPrice: { value: 38.5, currency: 'NZD' } },
  reasons: ['more_for_sale', 'price_drop'],
};

describe('digest email template', () => {
  it('links each release to its sell page', () => {
    expect(sellPageUrl(14756037)).toBe(
      'https://www.discogs.com/sell/release/14756037',
    );
    expect(buildDigestHtml('jordy', [alert])).toContain(
      'href="https://www.discogs.com/sell/release/14756037"',
    );
  });

  it('renders the count and lowest-price change in text', () => {
    const text = buildDigestText('jordy', [alert]);

    expect(text).toContain('Khruangbin & Leon Bridges - Texas Sun (2 more for sale and lowest price dropped)');
    expect(text).toContain('For sale: 2 → 4');
    expect(text).toContain('Lowest price: 45.00 NZD \u2192 38.50 NZD');
    expect(text).toContain('https://www.discogs.com/sell/release/14756037');
  });

  it('escapes titles and drops non-https thumbnails', () => {
    const html = buildDigestHtml('jordy', [
      { ...alert, title: '<script>x</script>', thumbnail: 'javascript:alert(1)' },
    ]);

    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('javascript:');
  });

  it('caps a large digest and says how many more changed', () => {
    const many = Array.from({ length: MAX_DIGEST_RELEASES + 7 }, (_, i) => ({
      ...alert,
      releaseId: i + 1,
      title: `Release ${i + 1}`,
    }));

    const text = buildDigestText('jordy', many);
    const html = buildDigestHtml('jordy', many);

    expect(text).toContain(`${MAX_DIGEST_RELEASES + 7} releases on your wantlist changed`);
    expect(text).toContain('7 more releases changed');
    expect(text.match(/sell\/release\//g)).toHaveLength(MAX_DIGEST_RELEASES);
    expect(html.match(/View copies for sale/g)).toHaveLength(MAX_DIGEST_RELEASES);
  });

  it('ranks releases back in stock first, then the biggest price drops', () => {
    const nzd = (value: number) => ({ value, currency: 'NZD' });
    const smallDrop: DigestAlert = {
      ...alert,
      releaseId: 1,
      previous: { numForSale: 3, lowestPrice: nzd(100) },
      current: { numForSale: 3, lowestPrice: nzd(90) },
      reasons: ['price_drop'],
    };
    const bigDrop: DigestAlert = {
      ...smallDrop,
      releaseId: 2,
      current: { numForSale: 3, lowestPrice: nzd(60) },
    };
    const backInStock: DigestAlert = {
      ...alert,
      releaseId: 3,
      previous: { numForSale: 0, lowestPrice: null },
      current: { numForSale: 1, lowestPrice: nzd(80) },
      reasons: ['more_for_sale'],
    };

    expect(rankAlerts([smallDrop, bigDrop, backInStock]).map(a => a.releaseId)).toEqual([3, 2, 1]);
  });
});
