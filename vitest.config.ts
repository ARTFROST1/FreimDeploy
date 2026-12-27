import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/db/vitest.config.ts',
      'packages/shared/vitest.config.ts',
      'server/vitest.config.ts',
      'ui/vitest.config.ts',
      'client-portal/vitest.config.ts',
      {
        test: {
          name: 'scripts',
          include: ['scripts/**/__tests__/**/*.test.ts'],
        },
      },
    ],
  },
});
