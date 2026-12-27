import { describe, it, expect } from 'vitest';
import {
  buildCategoryTree,
  categoryIndexesFromErrorPaths,
  describeCategoryErrors,
} from '../lib/category-tree';

// Каталог-UX A5 (спека D5): дерево категорий со счётчиками товаров для
// вкладки «Категории». Правила зеркалят buildCategoryOptions — см. шапку
// lib/category-tree.ts.

const cats = [
  { id: 'sofas', name: 'Диваны' },
  { id: 'sofa-straight', name: 'Прямые', parent: 'sofas' },
  { id: 'sofa-corner', name: 'Угловые', parent: 'sofas' },
  { id: 'tables', name: 'Столы' },
  { id: 'lost-child', name: 'Сирота', parent: 'deleted-parent' },
];

const entry = (category: unknown) => ({ frontmatter: { category } });

describe('buildCategoryTree', () => {
  it('строит два уровня: корни в порядке массива, дети сразу за родителем', () => {
    const tree = buildCategoryTree(cats, []);
    expect(tree.roots.map((r) => r.id)).toEqual(['sofas', 'tables', 'lost-child']);
    expect(tree.roots[0].children.map((c) => c.id)).toEqual(['sofa-straight', 'sofa-corner']);
    expect(tree.roots[1].children).toEqual([]);
  });

  it('orphan (битый parent) не прячется — уходит в конец корнем без детей', () => {
    const tree = buildCategoryTree(cats, []);
    const orphan = tree.roots[2];
    expect(orphan.id).toBe('lost-child');
    expect(orphan.children).toEqual([]);
  });

  it('счётчик узла — только прямые ссылки товаров, без агрегации по детям', () => {
    const entries = [
      entry('sofas'), // легаси: товар прямо на fork-категории
      entry('sofa-straight'),
      entry('sofa-straight'),
      entry('tables'),
    ];
    const tree = buildCategoryTree(cats, entries);
    expect(tree.roots[0].count).toBe(1); // sofas: только прямая ссылка
    expect(tree.roots[0].children[0].count).toBe(2); // sofa-straight
    expect(tree.roots[0].children[1].count).toBe(0); // sofa-corner
    expect(tree.roots[1].count).toBe(1); // tables
    expect(tree.uncategorizedCount).toBe(0);
  });

  it('пустая и битая категория товара считаются в uncategorizedCount', () => {
    const entries = [entry(''), entry(undefined), entry('no-such-id'), entry(42), entry('tables')];
    const tree = buildCategoryTree(cats, entries);
    expect(tree.uncategorizedCount).toBe(4);
    expect(tree.roots[1].count).toBe(1);
  });

  it('index узла — позиция в ИСХОДНОМ массиве (адрес карточки при вводе id)', () => {
    const tree = buildCategoryTree(cats, []);
    expect(tree.roots[0].index).toBe(0); // sofas
    expect(tree.roots[0].children[0].index).toBe(1); // sofa-straight
    expect(tree.roots[2].index).toBe(4); // lost-child
  });

  it('терпит не-массив и мусорные элементы — пустое дерево, всё в uncategorized', () => {
    expect(buildCategoryTree(undefined, [entry('x')])).toEqual({
      roots: [],
      uncategorizedCount: 1,
    });
    const tree = buildCategoryTree([{ id: 'ok', name: 'Ок' }, { broken: true }, null], []);
    expect(tree.roots.map((r) => r.id)).toEqual(['ok']);
  });
});

/**
 * CMS-F26 (живой прогон 2026-08-31, §10.4/§10.6 C): публикация дерева с
 * третьим уровнем честно отклонялась подробным русским сообщением, но на
 * экране клиент видел только «Исправьте поля: 1». Сообщение показывается под
 * полем — а справа во вкладке всегда ОДНА карточка, так что найти помеченное
 * поле можно было только перебрав дерево кликами.
 */
describe('categoryIndexesFromErrorPaths (CMS-F26)', () => {
  it('достаёт номер категории из ajv-пути', () => {
    expect(categoryIndexesFromErrorPaths(['/6/parent'])).toEqual([6]);
    expect(categoryIndexesFromErrorPaths(['/0/name', '/2/id'])).toEqual([0, 2]);
  });

  it('две ошибки в одной категории — это одна категория', () => {
    expect(categoryIndexesFromErrorPaths(['/3/name', '/3/parent'])).toEqual([3]);
  });

  it('порядок сохраняется — первым открываем первую по документу', () => {
    expect(categoryIndexesFromErrorPaths(['/5/id', '/1/name'])).toEqual([5, 1]);
  });

  it('путь без индекса пропускается, а не ломает разбор', () => {
    expect(categoryIndexesFromErrorPaths(['', '/parent', '/2/id'])).toEqual([2]);
  });
});

describe('describeCategoryErrors — сводка называет категории (CMS-F26)', () => {
  const CATS = [
    { id: 'sofa', name: 'Диваны' },
    { id: 'bed', name: 'Кровати' },
    { id: 'chair', name: 'Кресла' },
    { id: 'pouf', name: 'Пуфы' },
    { id: 'lvl3', name: 'Третий уровень' },
  ];

  it('одна категория — названа по имени', () => {
    expect(describeCategoryErrors(CATS, ['/4/parent'])).toBe(
      'Исправьте в категории: «Третий уровень»',
    );
  });

  it('несколько — перечислены', () => {
    expect(describeCategoryErrors(CATS, ['/0/name', '/1/id'])).toBe(
      'Исправьте в категориях: «Диваны», «Кровати»',
    );
  });

  it('длинный список сворачивается — строка должна оставаться читаемой', () => {
    expect(describeCategoryErrors(CATS, ['/0/a', '/1/a', '/2/a', '/3/a', '/4/a'])).toBe(
      'Исправьте в категориях: «Диваны», «Кровати», «Кресла» и ещё 2',
    );
  });

  it('без имени берётся id, без обоих — номер', () => {
    const cats = [{ id: 'only-id' }, {}];
    expect(describeCategoryErrors(cats, ['/0/x'])).toBe('Исправьте в категории: «only-id»');
    expect(describeCategoryErrors(cats, ['/1/x'])).toBe('Исправьте в категории: №2');
  });

  it('пустое имя не выдаётся за имя', () => {
    expect(describeCategoryErrors([{ id: 'x', name: '   ' }], ['/0/y'])).toBe(
      'Исправьте в категории: «x»',
    );
  });

  it('нечего сказать — null, и вызывающий откатится на счётчик', () => {
    expect(describeCategoryErrors(CATS, [])).toBeNull();
    expect(describeCategoryErrors(CATS, ['/parent'])).toBeNull();
    expect(describeCategoryErrors('не массив', ['/0/x'])).toBeNull();
  });
});
