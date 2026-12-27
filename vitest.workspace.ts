import { defineWorkspace } from 'vitest/config';

export default defineWorkspace([
  'packages/shared/vitest.config.ts',
  'packages/db/vitest.config.ts',
  'server/vitest.config.ts',
  'client-portal/vitest.config.ts',
  'ui/vitest.config.ts',
  {
    // Док-линтер: страховка графа документации (см. scripts/__tests__/docs-lint.test.ts).
    test: {
      name: 'docs',
      root: import.meta.dirname,
      include: ['scripts/__tests__/docs-lint.test.ts'],
    },
  },
  {
    // Всё остальное из scripts/__tests__: вендоринг бинарей в тарбол,
    // хелперы и агент бэкапа «настоящим шеллом», wiring установки.
    // Глоб, а не список файлов: забытый в списке тест не запускается нигде и
    // выглядит как зелёный — ровно тот класс ошибки, который эти тесты и ловят.
    test: {
      name: 'build',
      root: import.meta.dirname,
      include: ['scripts/__tests__/*.test.ts'],
      exclude: ['scripts/__tests__/docs-lint.test.ts'],
    },
  },
]);
