/**
 * Дерево категорий со счётчиками товаров (каталог-UX A5, спека D5) — ЧИСТАЯ
 * логика для левой панели вкладки «Категории» (CategoriesTab.tsx). Без React
 * и без импорта .tsx — CI-шаг юнит-тестов идёт до установки фронтовых
 * зависимостей (см. lib/route.ts, шапка).
 *
 * Правила построения зеркалят `buildCategoryOptions` (lib/category-options.ts)
 * — дерево вкладки обязано показывать ту же структуру, что видят группировка
 * списка и пикеры формы:
 *  - корни (без `parent`) — в порядке исходного массива, у каждого сразу его
 *    дети (тоже в порядке массива);
 *  - категория с нерезолвящимся `parent` (родителя удалили / данные
 *    посреди правки) НЕ прячется — добавляется в конец как корень без детей,
 *    ровно как orphan-хвост buildCategoryOptions;
 *  - счётчик узла — товары, ссылающиеся ИМЕННО на него (`frontmatter.category
 *    === id`), без агрегации по детям: то же значение, что totalCount его
 *    группы в filterAndGroupEntries;
 *  - `uncategorizedCount` — товары с пустой/битой категорией (id не найден
 *    среди категорий): контракт «Без категории» из filter-entries — битые
 *    данные должны мозолить глаза, а не исчезать.
 *
 * `index` узла — позиция категории в ИСХОДНОМ массиве значений коллекции:
 * стабильный адрес выбора карточки в CategoriesTab (id новой категории
 * меняется под руками при вводе — см. idDraft в SchemaForm — а индекс нет).
 */

/** Минимум, который дереву нужен от `EntrySummary` (полный тип — api.ts;
 *  сюда его не тянем, чтобы модуль не зависел от request-обвязки). */
export interface EntryLike {
  frontmatter: Record<string, unknown>;
}

export interface CategoryTreeNode {
  id: string;
  name: string;
  /** Позиция в исходном массиве категорий — адрес выбора карточки. */
  index: number;
  /** Товары, ссылающиеся именно на эту категорию. */
  count: number;
  children: CategoryTreeNode[];
}

export interface CategoryTree {
  roots: CategoryTreeNode[];
  /** Товары с пустой или нерезолвящейся категорией («Без категории»). */
  uncategorizedCount: number;
}

interface RawCat {
  id: string;
  name: string;
  parent?: string;
  index: number;
}

/** Терпит всё, что не массив (undefined до загрузки, сайт без коллекции
 *  categories) — как buildCategoryOptions: пустое дерево, товары целиком в
 *  uncategorized. */
export function buildCategoryTree(categoriesValue: unknown, entries: EntryLike[]): CategoryTree {
  const cats: RawCat[] = [];
  if (Array.isArray(categoriesValue)) {
    (categoriesValue as Array<Record<string, unknown>>).forEach((c, index) => {
      if (typeof c?.['id'] === 'string' && typeof c?.['name'] === 'string') {
        cats.push({
          id: c['id'] as string,
          name: c['name'] as string,
          parent:
            typeof c['parent'] === 'string' && c['parent'] !== ''
              ? (c['parent'] as string)
              : undefined,
          index,
        });
      }
    });
  }

  const knownIds = new Set(cats.map((c) => c.id));
  const counts = new Map<string, number>();
  let uncategorizedCount = 0;
  for (const e of entries) {
    const catId = e.frontmatter['category'];
    if (typeof catId === 'string' && catId !== '' && knownIds.has(catId)) {
      counts.set(catId, (counts.get(catId) ?? 0) + 1);
    } else {
      uncategorizedCount += 1;
    }
  }

  const node = (c: RawCat, children: CategoryTreeNode[] = []): CategoryTreeNode => ({
    id: c.id,
    name: c.name,
    index: c.index,
    count: counts.get(c.id) ?? 0,
    children,
  });

  const roots: CategoryTreeNode[] = [];
  const rootIds = new Set(cats.filter((c) => !c.parent).map((c) => c.id));
  for (const c of cats) {
    if (!c.parent) {
      roots.push(
        node(
          c,
          cats.filter((child) => child.parent === c.id).map((child) => node(child)),
        ),
      );
    }
  }
  // Orphan-хвост: parent задан, но не указывает на корень — в конец, как
  // корень без детей (двухуровневый инвариант astro-starter: дети orphan'а
  // сами уже не могут быть валидными, их не собираем).
  for (const c of cats) {
    if (c.parent && !rootIds.has(c.parent)) roots.push(node(c));
  }
  return { roots, uncategorizedCount };
}

/**
 * Индексы категорий, к которым относятся ошибки валидации (CMS-F26).
 *
 * Пути ошибок приходят от ajv в виде `/6/parent` — номер элемента массива
 * плюс поле. Во вкладке «Категории» справа показана ВСЕГДА ОДНА карточка, и
 * сообщение под полем видно, только если открыта именно та категория. Раньше
 * сводка говорила лишь «Исправьте поля: 1», и найти виноватую можно было
 * единственным способом — перебрать дерево кликами.
 *
 * Порядок сохраняется (первым идёт первый по документу), повторы убираются:
 * две ошибки в одной категории — это по-прежнему одна категория, которую надо
 * открыть.
 */
export function categoryIndexesFromErrorPaths(paths: readonly string[]): number[] {
  const out: number[] = [];
  for (const path of paths) {
    const m = /^\/(\d+)(?:\/|$)/.exec(path);
    if (!m) continue;
    const idx = Number(m[1]);
    if (!out.includes(idx)) out.push(idx);
  }
  return out;
}

/**
 * Сводка об ошибках, называющая категории по именам.
 *
 * Без имён клиент видит «Исправьте поля: 1» и не знает, куда смотреть.
 * Больше трёх имён не перечисляем — строка перестаёт читаться; остальные
 * сворачиваются в «и ещё N».
 */
export function describeCategoryErrors(value: unknown, paths: readonly string[]): string | null {
  if (!Array.isArray(value)) return null;
  const indexes = categoryIndexesFromErrorPaths(paths);
  if (indexes.length === 0) return null;
  const names = indexes.map((i) => {
    const item = value[i] as Record<string, unknown> | undefined;
    const name = item?.['name'];
    const id = item?.['id'];
    if (typeof name === 'string' && name.trim() !== '') return `«${name}»`;
    if (typeof id === 'string' && id.trim() !== '') return `«${id}»`;
    return `№${i + 1}`;
  });
  const shown = names.slice(0, 3).join(', ');
  const rest = names.length - 3;
  const tail = rest > 0 ? ` и ещё ${rest}` : '';
  const word = indexes.length === 1 ? 'категории' : 'категориях';
  return `Исправьте в ${word}: ${shown}${tail}`;
}
