import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'server',
    root: import.meta.dirname,
    include: ['src/**/__tests__/**/*.test.ts'],
    // Ни один серверный тест не ходит в сеть за DNS — разбор в test-setup.ts.
    setupFiles: ['./test-setup.ts'],
  },
});
