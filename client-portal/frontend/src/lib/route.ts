/**
 * Hash-роуты портала (каталог-UX, спека D1) — ЧИСТЫЙ парсер/сериализатор,
 * без React и без обращения к `location` (этим займётся `useRoute()` хук
 * следующего шага). Держится отдельно от .tsx по той же причине, что и
 * category-options.ts: CI-шаг юнит-тестов идёт до установки фронтовых
 * зависимостей, поэтому тестируемая логика не должна тянуть react.
 *
 * Инварианты:
 *  - parseRoute НИКОГДА не бросает: любой мусор (traversal, кириллица,
 *    пустые сегменты, лишняя глубина) → `{kind:'editor'}` — «домой», а не
 *    белый экран;
 *  - 'new' и 'categories' — зарезервированные сегменты третьей позиции,
 *    они не могут быть слагами (slug генерирует сервер, но защищаемся и на
 *    сериализации: formatRoute для такого slug отдаёт '#/');
 *  - formatRoute не способен изготовить хэш, который parseRoute не
 *    распарсит обратно в тот же Route (roundtrip-тест).
 */

export type Route =
  | { kind: 'editor' }
  | { kind: 'security' }
  | { kind: 'catalog-list'; collection: string }
  | { kind: 'catalog-new'; collection: string }
  | { kind: 'catalog-entry'; collection: string; slug: string }
  | { kind: 'catalog-categories'; collection: string };

/** Имя entries-коллекции — как ключи `SchemaDoc.entries` (латиница-первая,
 *  дальше латиница/цифры/подчёркивание/дефис, максимум 64). */
const COLLECTION_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
/** Slug записи — серверная грамматика slug-генератора (entries API). */
const SLUG_RE = /^[a-z0-9-]{1,64}$/;
/** Сегменты третьей позиции, занятые самими маршрутами. */
const RESERVED_SLUGS = new Set(['new', 'categories']);

const EDITOR: Route = { kind: 'editor' };

export function parseRoute(hash: string): Route {
  const path = hash.startsWith('#') ? hash.slice(1) : hash;
  if (path === '' || path === '/') return EDITOR;
  if (!path.startsWith('/')) return EDITOR;

  // Один или несколько хвостовых слэшей терпим (руками дописанный '/'),
  // но пустой сегмент В СЕРЕДИНЕ ('#/catalog//x') — мусор.
  const segments = path.replace(/\/+$/, '').slice(1).split('/');
  if (segments.some((s) => s === '')) return EDITOR;

  if (segments.length === 1 && segments[0] === 'security') return { kind: 'security' };

  if (segments[0] !== 'catalog') return EDITOR;
  const collection = segments[1];
  if (collection === undefined || !COLLECTION_RE.test(collection)) return EDITOR;

  if (segments.length === 2) return { kind: 'catalog-list', collection };
  if (segments.length === 3) {
    const tail = segments[2];
    if (tail === 'new') return { kind: 'catalog-new', collection };
    if (tail === 'categories') return { kind: 'catalog-categories', collection };
    if (SLUG_RE.test(tail)) return { kind: 'catalog-entry', collection, slug: tail };
  }
  return EDITOR;
}

export function formatRoute(route: Route): string {
  switch (route.kind) {
    case 'editor':
      return '#/';
    case 'security':
      return '#/security';
    case 'catalog-list':
      if (!COLLECTION_RE.test(route.collection)) return '#/';
      return `#/catalog/${route.collection}`;
    case 'catalog-new':
      if (!COLLECTION_RE.test(route.collection)) return '#/';
      return `#/catalog/${route.collection}/new`;
    case 'catalog-categories':
      if (!COLLECTION_RE.test(route.collection)) return '#/';
      return `#/catalog/${route.collection}/categories`;
    case 'catalog-entry':
      if (
        !COLLECTION_RE.test(route.collection) ||
        !SLUG_RE.test(route.slug) ||
        RESERVED_SLUGS.has(route.slug)
      )
        return '#/';
      return `#/catalog/${route.collection}/${route.slug}`;
  }
}
