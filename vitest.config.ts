import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/{unit,contract}/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Each worker holds its own in-memory Postgres; more than this swaps on a 16 GB laptop.
    maxWorkers: 3,
    // Vitest sets BASE_URL to its own value, so the contract tests read the target from here.
    env: process.env.BASE_URL ? { TARGET_URL: process.env.BASE_URL } : {},
  },
});
