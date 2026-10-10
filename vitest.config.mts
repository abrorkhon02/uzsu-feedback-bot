import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/bot/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/helpers/no-network.ts'],
  },
});
