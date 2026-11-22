import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'packages/**/*.test.ts',
      'apps/web/src/**/*.test.{ts,tsx}',
      'apps/desktop/src/**/*.test.ts',
      'tests/*.test.ts',
    ],
    environment: 'node',
    testTimeout: 10000,
  },
  esbuild: { jsx: 'automatic' },
});
