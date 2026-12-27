import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Тот же алиас, что у vite и tsconfig: иначе модуль, импортирующий '@/…',
  // собирается в приложении и падает под тестом.
  resolve: {
    alias: { '@': resolve(import.meta.dirname, 'src') },
  },
  test: {
    name: 'ui',
    root: import.meta.dirname,
    include: ['src/**/__tests__/**/*.test.ts'],
  },
});
