import { defineConfig } from 'vitest/config';

// Unit and bot tests. Bot tests use the in-memory store from tests/helpers.
export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/bot/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/helpers/no-network.ts'],
  },
});
