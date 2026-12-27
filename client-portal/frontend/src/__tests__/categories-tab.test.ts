import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Drift guard (образец — catalog-split.test.ts): вкладка «Категории»
// (каталог-UX A5, спека D5) читается прямо из исходников через fs, БЕЗ
// импорта .tsx — CI-шаг юнит-тестов идёт до установки фронтовых зависимостей
// (react), см. lib/route.ts. Ловит регрессии: возврат временного моста
// «категории через весь Editor» (TODO(A5) / initialCollection в App), утяжеление
// вкладки лишними загрузками (fetchAllCollections / fetchSitePages / iframe —
// ровно то, из-за чего «категории грузились долго») и локальные копии
// чистой логики дерева мимо lib/category-tree.

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('вкладка «Категории» (каталог-UX A5)', () => {
  it('App.tsx больше не держит временный мост категорий через Editor', () => {
    const src = read('../App.tsx');
    expect(src).not.toContain('TODO(A5');
    expect(src).not.toContain('initialCollection');
    // Маршрут catalog-categories обслуживает CatalogLayout — общий case-блок.
    expect(src).toMatch(/case 'catalog-categories':[\s\S]{0,600}<CatalogLayout/);
  });

  it('CategoriesTab лёгкий: один fetchCollection, никаких тяжёлых загрузок Editor', () => {
    const src = read('../CategoriesTab.tsx');
    expect(src).not.toContain('fetchAllCollections');
    expect(src).not.toContain('fetchSitePages');
    expect(src).not.toContain('iframe');
    expect(src).toMatch(/import\s*\{[^}]*fetchCollection[^}]*\}\s*from\s*['"]\.\/api['"]/);
    // Save/Publish — существующая черновиковая механика, не свои эндпоинты.
    expect(src).toContain('saveCollection');
    expect(src).toContain('publishCollection');
  });

  it('дерево и счётчики — только из lib/category-tree, undo — из use-history', () => {
    const src = read('../CategoriesTab.tsx');
    expect(src).toMatch(
      /import\s*\{[^}]*buildCategoryTree[^}]*\}\s*from\s*['"]\.\/lib\/category-tree['"]/,
    );
    expect(src).not.toMatch(/function buildCategoryTree/);
    expect(src).toMatch(/import\s*\{\s*useHistory\s*\}\s*from\s*['"]\.\/use-history['"]/);
  });

  it('CatalogLayout рендерит CategoriesTab на маршруте catalog-categories', () => {
    const src = read('../CatalogLayout.tsx');
    expect(src).toMatch(/import\s*\{\s*CategoriesTab\s*\}\s*from\s*['"]\.\/CategoriesTab['"]/);
    expect(src).toContain('<CategoriesTab');
    expect(src).toContain("'catalog-categories'");
  });

  it('сайдбар Editor уводит categories каталожного сайта на вкладку каталога', () => {
    const src = read('../Editor.tsx');
    // initialCollection-механика похоронена вместе с мостом (спека D1/D5).
    expect(src).not.toContain('initialCollection');
    expect(src).toMatch(/kind:\s*'catalog-categories'/);
    expect(src).toMatch(/import\s*\{\s*formatRoute\s*\}\s*from\s*['"]\.\/lib\/route['"]/);
  });

  it('CategoriesTab не заводит собственных beforeunload/confirm (инвариант A2)', () => {
    const src = read('../CategoriesTab.tsx');
    expect(src).not.toContain("addEventListener('beforeunload'");
    expect(src).not.toContain('window.confirm');
  });
});
