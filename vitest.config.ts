import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Module-level state (Discogs request pacing) is reset in the tests
    // themselves.
    restoreMocks: true,
  },
});
