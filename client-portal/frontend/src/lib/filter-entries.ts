/**
 * Фильтрация + группировка списка товаров (каталог-UX, спека D2) — чистое
 * расширение приватной `groupEntries` бывшего CatalogPage.tsx (с шага A3 —
 * единственная группировка, потребитель CatalogList.tsx). Без React —
 * CI-шаг юнит-тестов идёт до установки фронтовых зависимостей.
 *
 * Инварианты (спека D2):
 *  - товар с пустой/битой категорией ВСЕГДА виден — группа «Без категории»,
 *    последняя; фильтр `categoryId` его НЕ скрывает (позиция «never silently
 *    hide a record» — битые данные должны мозолить глаза, а не исчезать).
 *    Чипы и текстовый поиск к нему применяются как ко всем: инвариант — про
 *    резолв категории, не про содержательные фильтры;
 *  - `categoryId` по родительской категории включает её подкатегории
 *    (дети — это depth-1 хвост сразу за depth-0 родителем в порядке
 *    `buildCategoryOptions`, см. её контракт);
 *  - `categoryOptions` подавать НЕфильтрованным деревом (без mode — как
 *    `groupCategoryOptions` в CatalogLayout.tsx), иначе группы потеряют
 *    fork-категории;
 *  - порядок групп = порядок categoryOptions; группа с visibleCount 0 не
 *    показывается (никаких заголовков-пустышек), но totalCount у видимых
 *    групп считается ПО ВСЕМ записям группы — для счётчиков «N из M».
 */
import type { EntrySummary } from '../api';
import type { CategoryOption } from './category-options';
import { t } from '../i18n';

export interface EntryFilterOpts {
  /** id категории из дропдауна; null/undefined — фильтра нет. */
  categoryId?: string | null;
  /** Чипы тулбара; активные комбинируются по И. */
  onlyDraft?: boolean;
  onlyHit?: boolean;
  onlyNew?: boolean;
}

export interface EntryGroup {
  /** id категории; null — «Без категории». */
  id: string | null;
  name: string;
  items: EntrySummary[];
  /** Сколько записей в этой группе всего (до query/чипов/categoryId). */
  totalCount: number;
  /** Сколько показано: всегда === items.length, отдаётся для читаемости UI. */
  visibleCount: number;
}

function str(fm: Record<string, unknown>, key: string): string {
  const v = fm[key];
  return typeof v === 'string' ? v : '';
}

export function filterAndGroupEntries(
  entries: EntrySummary[],
  categoryOptions: CategoryOption[],
  query: string,
  opts: EntryFilterOpts = {},
): EntryGroup[] {
  const nameById = new Map(categoryOptions.map((opt) => [opt.id, opt.name]));

  // Ключ группы: id категории, если он резолвится, иначе '' («Без категории»).
  const groupKey = (e: EntrySummary): string => {
    const catId = str(e.frontmatter, 'category');
    return catId && nameById.has(catId) ? catId : '';
  };

  // categoryId → множество допустимых ключей: сама категория + её depth-1
  // дети (хвост сразу за depth-0 родителем — форма buildCategoryOptions).
  let allowed: Set<string> | null = null;
  if (opts.categoryId) {
    allowed = new Set([opts.categoryId]);
    const idx = categoryOptions.findIndex((opt) => opt.id === opts.categoryId);
    if (idx !== -1 && categoryOptions[idx].depth === 0) {
      for (let i = idx + 1; i < categoryOptions.length && categoryOptions[i].depth === 1; i++) {
        allowed.add(categoryOptions[i].id);
      }
    }
  }

  const q = query.trim().toLowerCase();
  const matchesQuery = (e: EntrySummary): boolean => {
    if (!q) return true;
    if (str(e.frontmatter, 'title').toLowerCase().includes(q)) return true;
    if (e.slug.toLowerCase().includes(q)) return true;
    const brands = e.frontmatter['brands'];
    if (
      Array.isArray(brands) &&
      brands.some((b) => typeof b === 'string' && b.toLowerCase().includes(q))
    ) {
      return true;
    }
    const tags = e.frontmatter['tags'];
    return (
      Array.isArray(tags) &&
      tags.some((tg) => typeof tg === 'string' && tg.toLowerCase().includes(q))
    );
  };

  const visible = entries.filter((e) => {
    const key = groupKey(e);
    // Инвариант: «Без категории» (key === '') не скрывается фильтром категории.
    if (allowed && key !== '' && !allowed.has(key)) return false;
    if (opts.onlyDraft && e.frontmatter['draft'] !== true) return false;
    if (opts.onlyHit && e.frontmatter['isHit'] !== true) return false;
    if (opts.onlyNew && e.frontmatter['isNew'] !== true) return false;
    return matchesQuery(e);
  });

  // totalCount — по ВСЕМ записям, не только видимым.
  const totals = new Map<string, number>();
  for (const e of entries) {
    const key = groupKey(e);
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }

  const buckets = new Map<string, EntrySummary[]>();
  for (const e of visible) {
    const key = groupKey(e);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key)!.push(e);
  }

  const groups: EntryGroup[] = [];
  for (const opt of categoryOptions) {
    const items = buckets.get(opt.id);
    if (items)
      groups.push({
        id: opt.id,
        name: opt.name,
        items,
        totalCount: totals.get(opt.id) ?? 0,
        visibleCount: items.length,
      });
  }
  const uncategorized = buckets.get('');
  if (uncategorized)
    groups.push({
      id: null,
      // Плоская коллекция (нет категорий вовсе, спека блога) — единственная
      // группа безымянная: UI не рендерит для неё заголовок «Без категории»,
      // который был бы бессмысленным (категорий не существует в принципе).
      name: categoryOptions.length === 0 ? '' : t('catalogUncategorized'),
      items: uncategorized,
      totalCount: totals.get('') ?? 0,
      visibleCount: uncategorized.length,
    });
  return groups;
}
