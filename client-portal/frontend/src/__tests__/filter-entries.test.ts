import { describe, it, expect } from 'vitest';
import { filterAndGroupEntries } from '../lib/filter-entries';
import type { CategoryOption } from '../lib/category-options';
import type { EntrySummary } from '../api';

/**
 * Каталог-UX A1 (спека D2): чистая фильтрация+группировка списка товаров —
 * расширение groupEntries из CatalogPage.tsx. Инварианты:
 *  - товар с пустой/битой категорией ВСЕГДА виден (группа «Без категории»),
 *    в том числе при активном фильтре categoryId;
 *  - фильтр categoryId по родительской категории включает её подкатегории;
 *  - порядок групп = порядок buildCategoryOptions (нефильтрованное дерево),
 *    «Без категории» — всегда последняя;
 *  - totalCount — сколько товаров в группе всего, visibleCount — сколько
 *    осталось после фильтров; группа с visibleCount 0 не показывается.
 */

const CATS: CategoryOption[] = [
  { id: 'mebel', name: 'Мебель', depth: 0 },
  { id: 'divany', name: 'Диваны', depth: 1 },
  { id: 'kresla', name: 'Кресла', depth: 1 },
  { id: 'svet', name: 'Свет', depth: 0 },
];

function mk(slug: string, frontmatter: Record<string, unknown>): EntrySummary {
  return { slug, frontmatter, hasBody: false, sha: `sha-${slug}` };
}

const ENTRIES: EntrySummary[] = [
  mk('divan-rio', { title: 'Диван Рио', category: 'divany', isHit: true }),
  mk('divan-lux', { title: 'Диван Люкс', category: 'divany', draft: true }),
  mk('kreslo-boss', { title: 'Кресло Босс', category: 'kresla', isNew: true, brands: ['Ikea'] }),
  mk('lampa-sun', { title: 'Лампа Сан', category: 'svet' }),
  mk('ghost-item', { title: 'Призрак', category: 'net-takoy' }), // битая категория
  mk('no-cat', { title: 'Без роду', brands: ['NoName'] }), // категории нет вовсе
];

describe('filterAndGroupEntries', () => {
  it('пустой запрос без фильтров — все группы в порядке категорий, «Без категории» последняя', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '', {});
    expect(groups.map((g) => g.name)).toEqual(['Диваны', 'Кресла', 'Свет', 'Без категории']);
    expect(groups.map((g) => g.id)).toEqual(['divany', 'kresla', 'svet', null]);
    expect(groups[0].items.map((e) => e.slug)).toEqual(['divan-rio', 'divan-lux']);
    expect(groups[3].items.map((e) => e.slug)).toEqual(['ghost-item', 'no-cat']);
  });

  it('totalCount === visibleCount без фильтров', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '');
    for (const g of groups) {
      expect(g.visibleCount).toBe(g.items.length);
      expect(g.totalCount).toBe(g.items.length);
    }
  });

  it('битая/пустая категория всегда видна — даже при фильтре categoryId', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '', { categoryId: 'svet' });
    expect(groups.map((g) => g.id)).toEqual(['svet', null]);
    expect(groups[1].items.map((e) => e.slug)).toEqual(['ghost-item', 'no-cat']);
  });

  it('фильтр по родительской категории включает подкатегории', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '', { categoryId: 'mebel' });
    expect(groups.map((g) => g.id)).toEqual(['divany', 'kresla', null]);
  });

  it('фильтр по подкатегории — только она (соседняя подкатегория скрыта)', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '', { categoryId: 'divany' });
    expect(groups.map((g) => g.id)).toEqual(['divany', null]);
  });

  it('categoryId: null / undefined — фильтра нет', () => {
    expect(filterAndGroupEntries(ENTRIES, CATS, '', { categoryId: null })).toEqual(
      filterAndGroupEntries(ENTRIES, CATS, ''),
    );
  });

  it('чип «Черновики»', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '', { onlyDraft: true });
    expect(groups).toHaveLength(1);
    expect(groups[0].items.map((e) => e.slug)).toEqual(['divan-lux']);
    expect(groups[0].totalCount).toBe(2); // всего диванов два
    expect(groups[0].visibleCount).toBe(1);
  });

  it('чип «Хиты» и «Новинки»', () => {
    const hits = filterAndGroupEntries(ENTRIES, CATS, '', { onlyHit: true });
    expect(hits.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['divan-rio']);
    const news = filterAndGroupEntries(ENTRIES, CATS, '', { onlyNew: true });
    expect(news.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['kreslo-boss']);
  });

  it('комбинация чипов — И (одновременно), несовместимая даёт пусто', () => {
    const both = filterAndGroupEntries(ENTRIES, CATS, '', { onlyDraft: true, onlyHit: true });
    expect(both).toEqual([]);
  });

  it('чипы применяются и к «Без категории» (инвариант — про категорию, не про чипы)', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, '', { onlyHit: true });
    expect(groups.some((g) => g.id === null)).toBe(false);
  });

  it('поиск по title, регистронезависимо', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, 'рИО', {});
    expect(groups.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['divan-rio']);
  });

  it('поиск по slug', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, 'lampa', {});
    expect(groups.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['lampa-sun']);
  });

  it('поиск по brands', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, 'ikea', {});
    expect(groups.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['kreslo-boss']);
    const noname = filterAndGroupEntries(ENTRIES, CATS, 'noname', {});
    expect(noname.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['no-cat']);
  });

  it('поиск: totalCount хранит размер группы до фильтра, visibleCount — после', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, 'rio', {});
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe('divany');
    expect(groups[0].totalCount).toBe(2);
    expect(groups[0].visibleCount).toBe(1);
  });

  it('группа, где после фильтра пусто, не показывается (без заголовков-пустышек)', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, 'divan', {});
    expect(groups.map((g) => g.id)).toEqual(['divany']);
  });

  it('пустой список — пустой результат; запрос из пробелов = пустой запрос', () => {
    expect(filterAndGroupEntries([], CATS, '')).toEqual([]);
    expect(filterAndGroupEntries(ENTRIES, CATS, '   ')).toEqual(
      filterAndGroupEntries(ENTRIES, CATS, ''),
    );
  });

  it('поиск + чип + категория работают вместе', () => {
    const groups = filterAndGroupEntries(ENTRIES, CATS, 'диван', {
      categoryId: 'mebel',
      onlyHit: true,
    });
    expect(groups.flatMap((g) => g.items.map((e) => e.slug))).toEqual(['divan-rio']);
  });

  it('поиск находит по тегу', () => {
    const posts = [
      { slug: 'a', frontmatter: { title: 'Первый', tags: ['гайд', 'пример'] } },
      { slug: 'b', frontmatter: { title: 'Второй', tags: [] } },
    ] as any;
    const groups = filterAndGroupEntries(posts, [], 'гайд', {});
    expect(groups.flatMap((g) => g.items).map((e) => e.slug)).toEqual(['a']);
  });

  it('без категорий — одна группа без имени (UI не рисует заголовок)', () => {
    const posts = [{ slug: 'a', frontmatter: { title: 'Пост' } }] as any;
    const groups = filterAndGroupEntries(posts, [], '', {});
    expect(groups).toHaveLength(1);
    expect(groups[0].name).toBe('');
  });
});
