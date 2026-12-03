import { describe, expect, it } from 'vitest';

// Live smoke test against the real Discogs API - skipped unless LIVE_SMOKE=1.
//
//   LIVE_SMOKE=1 DISCOGS_USER_TOKEN=... pnpm exec vitest run test/liveSmoke.test.ts
//
// Makes two paced requests. Keep it occasional.
describe.runIf(process.env.LIVE_SMOKE === '1')('live Discogs API', () => {
  it(
    'reads marketplace stats for a known release',
    { timeout: 60000 },
    async () => {
      const { getMarketplaceStats } = await import('../src/discogsApi');

      const stats = await getMarketplaceStats(
        14756037,
        process.env.DISCOGS_USER_TOKEN,
      );

      expect(stats.numForSale).toBeGreaterThanOrEqual(0);
      if (stats.lowestPrice) {
        expect(stats.lowestPrice.currency).toMatch(/^[A-Z]{3}$/);
      }
    },
  );

  it(
    'reads the first wantlist page for a public wantlist',
    { timeout: 60000 },
    async () => {
      const { getWantlistPage } = await import('../src/discogsApi');

      const page = await getWantlistPage(
        process.env.LIVE_SMOKE_USERNAME || 'jordyfrog',
        1,
        process.env.DISCOGS_USER_TOKEN,
      );

      expect(page.pages).toBeGreaterThan(0);
      expect(page.releases[0].id).toBeGreaterThan(0);
    },
  );
});
