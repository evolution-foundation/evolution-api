import { defineConfig } from 'vitest/config';

import base from './vitest.config';

// Standalone (not mergeConfig): mergeConfig concatenates include/exclude arrays with the base ones.
export default defineConfig({
  resolve: base.resolve,
  test: {
    include: ['test/integration/**/*.test.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
    environment: 'node',
  },
});
