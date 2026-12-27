import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Drift guard (образец — route-wiring.test.ts): разбиение каталога
// (каталог-UX A3, спека D2/D3) читается прямо из исходников через fs, БЕЗ
// импорта .tsx — CI-шаг юнит-тестов идёт до установки фронтовых зависимостей
// (react), см. lib/route.ts. Ловит регрессии: кто-то возвращает локальные
// копии чистой логики (groupEntries / buildEntryUrl / isForkCategory /
// раскладку секций) в .tsx мимо lib/*, воскрешает CatalogPage.tsx или
// повторно вводит refreshList на happy-path сохранения.

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('разбиение каталога (каталог-UX A3)', () => {
  it('CatalogPage.tsx удалён — маршруты каталога обслуживает CatalogLayout', () => {
    expect(existsSync(fileURLToPath(new URL('../CatalogPage.tsx', import.meta.url)))).toBe(false);
    expect(read('../App.tsx')).toMatch(
      /import\s*\{\s*CatalogLayout\s*\}\s*from\s*['"]\.\/CatalogLayout['"]/,
    );
  });

  it('CatalogList фильтрует и группирует ТОЛЬКО через lib/filter-entries', () => {
    const src = read('../CatalogList.tsx');
    expect(src).toMatch(
      /import\s*\{\s*filterAndGroupEntries\s*\}\s*from\s*['"]\.\/lib\/filter-entries['"]/,
    );
    // Локальная копия groupEntries (дрейф от инвариантов «Без категории» /
    // нефильтрованного дерева) не возвращается.
    expect(src).not.toMatch(/function groupEntries/);
  });

  it('buildEntryUrl/isForkCategory — только из lib/entry-url, локальных копий в .tsx нет', () => {
    for (const file of ['../CatalogLayout.tsx', '../CatalogList.tsx', '../ProductForm.tsx']) {
      const src = read(file);
      expect(src).not.toMatch(/function buildEntryUrl/);
      expect(src).not.toMatch(/function isForkCategory/);
    }
    expect(read('../CatalogLayout.tsx')).toMatch(
      /import\s*\{[^}]*buildEntryUrl[^}]*isForkCategory[^}]*\}\s*from\s*['"]\.\/lib\/entry-url['"]/,
    );
    expect(read('../CatalogList.tsx')).toMatch(/from\s*['"]\.\/lib\/entry-url['"]/);
  });

  it('ProductForm раскладывает секции через lib/form-sections', () => {
    const src = read('../ProductForm.tsx');
    expect(src).toMatch(
      /import\s*\{\s*buildFormSections\s*\}\s*from\s*['"]\.\/lib\/form-sections['"]/,
    );
  });

  it('refreshList в CatalogLayout остаётся только в recovery-путях (долг ROADMAP закрыт)', () => {
    const src = read('../CatalogLayout.tsx');
    // Happy-path save/delete патчит список локально…
    expect(src).toContain('patchEntryInList(fresh)');
    expect(src).toContain('removeEntryFromList(editingSlug)');
    // …а полных перезагрузок ровно две: stale-after-save (submit) и
    // «Обновить список» (refreshListThenBackToList). 3 совпадения =
    // 1 определение + 2 recovery-вызова; новое совпадение — повод перечитать
    // doc comment refreshList, а не молча поднять число.
    const calls = src.match(/refreshList\(\)/g) ?? [];
    expect(calls.length).toBe(3);
  });
});
