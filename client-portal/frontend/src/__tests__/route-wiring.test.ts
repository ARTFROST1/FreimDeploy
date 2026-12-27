import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Drift guard (образец — collections-filter.test.ts): проводка hash-роутинга
// (каталог-UX A2) читается прямо из исходников через fs, БЕЗ импорта .tsx —
// CI-шаг юнит-тестов идёт до установки фронтовых зависимостей (react), см.
// lib/route.ts. Ловит три класса регрессий: App снова заводит собственные
// show*-флаги вместо роутера; кто-то возвращает parseRoute/formatRoute-логику
// «своими руками» мимо lib/route; Editor/каталог (A3: CatalogLayout,
// CatalogList, ProductForm) снова вешают свой beforeunload (двойной guard).

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('роутинг-провода (каталог-UX A2)', () => {
  it('use-route.ts — единственный владелец hashchange-подписки, guard-confirm и beforeunload', () => {
    const src = read('../use-route.ts');
    expect(src).toMatch(
      /import\s*\{[^}]*parseRoute[^}]*formatRoute[^}]*\}\s*from\s*['"]\.\/lib\/route['"]/,
    );
    expect(src).toContain("window.addEventListener('hashchange'");
    expect(src).toContain("window.addEventListener('beforeunload'");
    expect(src).toContain("window.confirm(t('routeDiscardConfirm'))");
  });

  it('App.tsx ходит через useRoute и сериализует крошки через formatRoute', () => {
    const src = read('../App.tsx');
    expect(src).toMatch(/import\s*\{\s*useRoute\s*\}\s*from\s*['"]\.\/use-route['"]/);
    // Хлебная крошка строит href тем же formatRoute из lib/route — не руками.
    expect(src).toMatch(/import\s*\{[^}]*formatRoute[^}]*\}\s*from\s*['"]\.\/lib\/route['"]/);
    expect(src).toContain('formatRoute(');
    // Экраны выбирает роут, а не похороненные в A2 булевы show*-флаги.
    expect(src).not.toContain('showSecurity');
    expect(src).not.toContain('showCatalog');
    expect(src).not.toContain('setEditorInitialCollection');
  });

  it('Editor и компоненты каталога больше не вешают собственный beforeunload', () => {
    for (const file of [
      '../Editor.tsx',
      '../CatalogLayout.tsx',
      '../CatalogList.tsx',
      '../ProductForm.tsx',
    ]) {
      expect(read(file)).not.toContain("addEventListener('beforeunload'");
    }
  });

  it('компоненты каталога не держат собственного confirm — подтверждает только route-guard', () => {
    for (const file of ['../CatalogLayout.tsx', '../CatalogList.tsx', '../ProductForm.tsx']) {
      const src = read(file);
      expect(src).not.toContain('window.confirm');
      expect(src).not.toContain('confirmDiscardIfDirty');
    }
  });
});
