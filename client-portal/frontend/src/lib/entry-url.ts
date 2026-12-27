/**
 * URL-логика записей каталога (каталог-UX, спека D2/D6) — чистый модуль без
 * React (CI-ловушка: юнит-тесты идут до установки фронтовых зависимостей).
 *
 * `buildEntryUrl` и `isForkCategory` ПЕРЕНЕСЕНЫ из CatalogPage.tsx 1:1
 * (шаг A1 разбиения 1476-строчного файла); с шага A3 их импортируют
 * CatalogLayout.tsx и CatalogList.tsx (drift-guard: catalog-split.test.ts).
 * `matchEntryPath` — новый матчер моста из iframe (D6): путь страницы
 * превью → {collection, slug}.
 */
import type { EntriesContract, JsonSchemaDef } from '../api';
import { hasCategoriesRef } from './collection-caps';

/** Slug записи — та же грамматика, что в lib/route.ts. */
const SLUG_RE = /^[a-z0-9-]{1,64}$/;

/**
 * `siteUrl + routeBase + категорийный путь + slug + '/'` for a published
 * entry's preview link. The category path is `parent/id` when the category
 * has a parent, else just `id` (brief's own spec) — resolved by looking the
 * entry's `category` id up in the raw `categories` collection value, same
 * source `buildCategoryOptions` reads. Falls back to skipping the category
 * segment entirely if the id doesn't resolve (an orphaned/blank category
 * reference) rather than emitting a doubled slash.
 */
export function buildEntryUrl(
  siteUrl: string,
  routeBase: string,
  categoriesValue: unknown,
  categoryId: unknown,
  slug: string,
): string {
  const cats = Array.isArray(categoriesValue)
    ? (categoriesValue as Array<Record<string, unknown>>)
    : [];
  let categoryPath = '';
  if (typeof categoryId === 'string' && categoryId) {
    const cat = cats.find((c) => c['id'] === categoryId);
    if (cat) {
      const parent =
        typeof cat['parent'] === 'string' && cat['parent'] ? (cat['parent'] as string) : '';
      categoryPath = parent ? `${parent}/${categoryId}` : categoryId;
    }
  }
  const segments = [routeBase.replace(/\/+$/, ''), categoryPath, slug].filter(Boolean);
  return `${siteUrl}${segments.join('/')}/`;
}

/**
 * Round-2 (post-review) fix: whether `categoryId` names a category that has
 * its OWN children — a "fork" a product can never validly live directly
 * under, since `productCategoryOptions` (`mode: 'leaf'`) excludes it from
 * the picker going forward. A product assigned to one BEFORE that picker
 * existed (or before a formerly-leaf category grew a child under it) is
 * still legacy data on GitHub — `astro-starter`'s own build has no route
 * for "a product filed directly under a category that also has
 * sub-categories" (routing goes by the category's OWN two-level path, not
 * the product's), so its preview link would 404 if built. Every call site
 * that would otherwise show/build a preview link checks this first.
 */
export function isForkCategory(categoriesValue: unknown, categoryId: unknown): boolean {
  if (typeof categoryId !== 'string' || !categoryId) return false;
  if (!Array.isArray(categoriesValue)) return false;
  return (categoriesValue as Array<Record<string, unknown>>).some(
    (c) => c['parent'] === categoryId,
  );
}

/**
 * Есть ли среди категорий такая с этим `id` (CMS-F25).
 *
 * Нужна мосту из iframe: `matchEntryPath` сознательно не отличает страницу
 * товара от страницы категории — у неё нет данных категорий, — и её же
 * комментарий вменяет сверку вызывающему. Раньше сверки не было ни у кого, и
 * на `/katalog/bed/` появлялась кнопка «Редактировать этот товар», ведущая на
 * `#/catalog/products/bed` — записи с таким слагом нет, клиент упирался в
 * «Запись не найдена».
 *
 * Отличается от `isForkCategory` намеренно: та отвечает «есть ли У ЭТОЙ
 * категории дети» (её страница-развилка не имеет собственного URL товара),
 * здесь же вопрос проще — «а категория ли это вообще».
 */
export function isCategoryId(categoriesValue: unknown, id: unknown): boolean {
  if (typeof id !== 'string' || !id) return false;
  if (!Array.isArray(categoriesValue)) return false;
  return (categoriesValue as Array<Record<string, unknown>>).some((c) => c['id'] === id);
}

export interface EntryPathMatch {
  collection: string;
  slug: string;
}

/**
 * Мост из iframe (D6): по `path` страницы превью найти entries-коллекцию,
 * под чей `routeBase` он попадает, и вытащить slug — последний непустой
 * сегмент, если он валиден по slug-грамматике. Query/hash-хвосты
 * отбрасываются; точное равенство routeBase (корень каталога) — не матч.
 *
 * Принимает любой объект с `routeBase` на значение (структурный
 * `Pick<EntriesContract, 'routeBase'>`), так что и полный `SchemaDoc.entries`,
 * и облегчённый listing-контракт подходят без переупаковки.
 *
 * СОЗНАТЕЛЬНО не отличает страницу товара от страницы категории с
 * slug-подобным именем (у матчера нет данных категорий): вызывающий обязан
 * сверить slug — на странице категории кнопки «Редактировать эту запись» быть
 * не должно (инвариант D6). Для плоских коллекций (без ref:categories) сверка
 * не нужна: правило одного сегмента отвечает автоматически — настоящая запись
 * живёт ровно на /routeBase/<slug>/, всё глубже — служебные маршруты сайта.
 * Сверку делает `Editor.tsx` через `isCategoryId` ниже; до CMS-F21…F26 её не
 * делал никто, и требование висело только в этом комментарии.
 * routeBase `'/'` (корень сайта) не матчится вовсе — матчилось бы всё.
 * При вложенных routeBase выигрывает самый длинный (самый специфичный).
 */
export function matchEntryPath(
  path: string,
  entries: Record<string, Pick<EntriesContract, 'routeBase'> & { itemSchema?: JsonSchemaDef }>,
): EntryPathMatch | null {
  const clean = path.split('?')[0].split('#')[0];
  let best: { collection: string; slug: string; baseLength: number } | null = null;
  for (const [collection, contract] of Object.entries(entries)) {
    const base = contract.routeBase.replace(/\/+$/, '');
    if (base === '' || !base.startsWith('/')) continue;
    if (clean !== base && !clean.startsWith(`${base}/`)) continue;
    const rest = clean
      .slice(base.length)
      .split('/')
      .filter((s) => s !== '');
    if (rest.length === 0) continue; // сам routeBase — корень каталога
    const slug = rest[rest.length - 1];
    if (!SLUG_RE.test(slug)) continue;
    // Плоская коллекция (нет ref:categories): настоящая запись живёт ровно на
    // одном сегменте под routeBase — /blog/<slug>/. Всё глубже (/blog/page/2/) —
    // служебные маршруты сайта; без этого правила пагинация давала ложную кнопку
    // «Редактировать…» → «Запись не найдена» (тот же класс, что CMS-F25).
    // Контракт без itemSchema — старое поведение: не ужесточаем вслепую.
    if (
      contract.itemSchema !== undefined &&
      !hasCategoriesRef(contract.itemSchema) &&
      rest.length !== 1
    )
      continue;
    if (!best || base.length > best.baseLength)
      best = { collection, slug, baseLength: base.length };
  }
  return best ? { collection: best.collection, slug: best.slug } : null;
}
