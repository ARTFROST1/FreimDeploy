import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'client-portal',
    root: import.meta.dirname,
    include: ['src/**/__tests__/**/*.test.ts', 'frontend/src/**/__tests__/**/*.test.ts'],
  },
});
