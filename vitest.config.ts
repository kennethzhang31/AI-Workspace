import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/*.test.ts', 'apps/web/src/**/*.test.{ts,tsx}', 'tests/*.test.ts'],
    environment: 'node',
    testTimeout: 10000,
  },
  esbuild: { jsx: 'automatic' },
});
