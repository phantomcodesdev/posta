import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Integration suites share a single Neon PostgreSQL database with a global transactional
    // outbox table (`outbox_events`), so test files execute sequentially to avoid cross-suite
    // outbox claiming and connection pool contention.
    fileParallelism: false,
    clearMocks: true,
    restoreMocks: true,
  },
});
