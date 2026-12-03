import { describe, expect, it } from 'vitest';
import {
  buildDigestHtml,
  buildDigestText,
  sellPageUrl,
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
});
