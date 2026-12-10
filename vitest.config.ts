import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const root = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Integration tests boot the built API and need Postgres and Redis: see vitest.integration.config.ts.
    exclude: [...configDefaults.exclude, 'test/integration/**'],
    environment: 'node',
  },
  resolve: {
    alias: [
      { find: /^@prisma\/client$/, replacement: root('./prisma/generated/client/client.ts') },
      { find: '@api', replacement: root('./src/api') },
      { find: '@cache', replacement: root('./src/cache') },
      { find: '@config', replacement: root('./src/config') },
      { find: '@exceptions', replacement: root('./src/exceptions') },
      { find: '@libs', replacement: root('./src/libs') },
      { find: '@licensing', replacement: root('./src/licensing') },
      { find: '@utils', replacement: root('./src/utils') },
      { find: '@validate', replacement: root('./src/validate') },
    ],
  },
});
