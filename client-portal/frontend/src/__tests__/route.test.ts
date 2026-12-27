import { describe, it, expect } from 'vitest';
import { parseRoute, formatRoute, type Route } from '../lib/route';

/**
 * Каталог-UX A1 (спека D1): свой hash-роутер портала. Инварианты:
 * любой мусор парсится в `{kind:'editor'}` (никогда не бросаем),
 * 'new'/'categories' — зарезервированные сегменты (не слаги),
 * formatRoute не способен изготовить хэш, который parseRoute не понял бы.
 */

const EDITOR: Route = { kind: 'editor' };

describe('parseRoute', () => {
  it('пустой hash и голый # — Editor', () => {
    expect(parseRoute('')).toEqual(EDITOR);
    expect(parseRoute('#')).toEqual(EDITOR);
    expect(parseRoute('#/')).toEqual(EDITOR);
  });

  it('#/security', () => {
    expect(parseRoute('#/security')).toEqual({ kind: 'security' });
  });

  it('#/catalog/<collection> — список', () => {
    expect(parseRoute('#/catalog/products')).toEqual({
      kind: 'catalog-list',
      collection: 'products',
    });
  });

  it('терпит хвостовой слэш', () => {
    expect(parseRoute('#/catalog/products/')).toEqual({
      kind: 'catalog-list',
      collection: 'products',
    });
    expect(parseRoute('#/security/')).toEqual({ kind: 'security' });
  });

  it('зарезервированные сегменты new и categories — не слаги', () => {
    expect(parseRoute('#/catalog/products/new')).toEqual({
      kind: 'catalog-new',
      collection: 'products',
    });
    expect(parseRoute('#/catalog/products/categories')).toEqual({
      kind: 'catalog-categories',
      collection: 'products',
    });
  });

  it('#/catalog/<c>/<slug> — карточка товара', () => {
    expect(parseRoute('#/catalog/products/divan-rio')).toEqual({
      kind: 'catalog-entry',
      collection: 'products',
      slug: 'divan-rio',
    });
  });

  it('мусор — Editor: неизвестные пути, лишняя глубина, пустые сегменты', () => {
    expect(parseRoute('#/foo')).toEqual(EDITOR);
    expect(parseRoute('#/catalog')).toEqual(EDITOR);
    expect(parseRoute('#/catalog/products/divan-rio/extra')).toEqual(EDITOR);
    expect(parseRoute('#/catalog//divan-rio')).toEqual(EDITOR);
    expect(parseRoute('security')).toEqual(EDITOR); // без ведущего /
  });

  it('невалидная коллекция — Editor', () => {
    expect(parseRoute('#/catalog/1products')).toEqual(EDITOR); // с цифры
    expect(parseRoute('#/catalog/продукты')).toEqual(EDITOR);
    expect(parseRoute(`#/catalog/${'a'.repeat(65)}`)).toEqual(EDITOR);
  });

  it('невалидный slug — Editor', () => {
    expect(parseRoute('#/catalog/products/Divan')).toEqual(EDITOR); // верхний регистр
    expect(parseRoute('#/catalog/products/div_an')).toEqual(EDITOR); // подчёркивание
    expect(parseRoute(`#/catalog/products/${'a'.repeat(65)}`)).toEqual(EDITOR);
  });

  it('traversal-строки — Editor', () => {
    expect(parseRoute('#/../etc/passwd')).toEqual(EDITOR);
    expect(parseRoute('#/catalog/../security')).toEqual(EDITOR);
    expect(parseRoute('#/catalog/products/%2e%2e')).toEqual(EDITOR);
    expect(parseRoute('#/catalog/products/..')).toEqual(EDITOR);
  });
});

describe('formatRoute + roundtrip', () => {
  const ROUTES: Route[] = [
    { kind: 'editor' },
    { kind: 'security' },
    { kind: 'catalog-list', collection: 'products' },
    { kind: 'catalog-new', collection: 'products' },
    { kind: 'catalog-entry', collection: 'products', slug: 'divan-rio' },
    { kind: 'catalog-categories', collection: 'products' },
  ];

  it('parseRoute(formatRoute(r)) === r для всех видов', () => {
    for (const r of ROUTES) {
      expect(parseRoute(formatRoute(r))).toEqual(r);
    }
  });

  it('точная сериализация', () => {
    expect(formatRoute({ kind: 'editor' })).toBe('#/');
    expect(formatRoute({ kind: 'security' })).toBe('#/security');
    expect(formatRoute({ kind: 'catalog-list', collection: 'products' })).toBe(
      '#/catalog/products',
    );
    expect(formatRoute({ kind: 'catalog-new', collection: 'products' })).toBe(
      '#/catalog/products/new',
    );
    expect(formatRoute({ kind: 'catalog-entry', collection: 'products', slug: 'divan-rio' })).toBe(
      '#/catalog/products/divan-rio',
    );
    expect(formatRoute({ kind: 'catalog-categories', collection: 'products' })).toBe(
      '#/catalog/products/categories',
    );
  });

  it('slug "new"/"categories" в catalog-entry не сериализуется в двусмысленный хэш — даёт #/', () => {
    expect(formatRoute({ kind: 'catalog-entry', collection: 'products', slug: 'new' })).toBe('#/');
    expect(formatRoute({ kind: 'catalog-entry', collection: 'products', slug: 'categories' })).toBe(
      '#/',
    );
  });

  it('невалидные collection/slug при сериализации — #/ (не изготовить битый хэш)', () => {
    expect(formatRoute({ kind: 'catalog-list', collection: '1bad' })).toBe('#/');
    expect(formatRoute({ kind: 'catalog-entry', collection: 'products', slug: 'BAD' })).toBe('#/');
  });
});
