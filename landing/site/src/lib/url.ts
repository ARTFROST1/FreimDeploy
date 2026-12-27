/**
 * ============================================================================
 *  БАЗОВЫЙ ПУТЬ — единственная точка склейки внутренних адресов.
 * ----------------------------------------------------------------------------
 *  Сайт отдаётся с подпутём (`base: '/FreimDeploy'` в astro.config.mjs), а
 *  Astro НЕ переписывает `href` в разметке автоматически: `href="/terms/"`
 *  соберётся как есть и на Pages укажет в пустоту. Локально при `base: '/'`
 *  этого не видно — ошибка всплывает только на боевом хосте, поэтому правило
 *  жёсткое: ни один внутренний путь не пишется от корня руками.
 *
 *      <a href={url('/terms/')}>              ✅
 *      <a href={url('/#deploy')}>             ✅
 *      <a href="/terms/">                     ❌ сломается на Pages
 *
 *  Ассеты, импортированные через `import` или `<ContentImage>`, base получают
 *  сами (это делает Vite) — их прогонять через `url()` не нужно и нельзя.
 *
 *  Появится свой домен: `base` становится '/', и все вызовы `url()` начинают
 *  возвращать ровно то, что в них передали. Менять разметку не придётся.
 * ============================================================================
 */

/** Base с гарантированным слэшем на конце: '/FreimDeploy/' либо '/'. */
function baseWithSlash(): string {
  const raw = import.meta.env.BASE_URL || '/';
  return raw.endsWith('/') ? raw : `${raw}/`;
}

/**
 * Приклеивает базовый путь к внутреннему адресу.
 *
 * Внешние адреса (`https://`, `mailto:`, `tel:`) возвращаются нетронутыми —
 * так вызов безопасно ставить в компонент, который принимает и то и другое.
 */
export function url(path = '/'): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('//')) return path;

  const base = baseWithSlash();

  // Голый якорь ('#deploy') адресует текущую страницу — base ему не нужен.
  if (path.startsWith('#')) return path;

  // Отрезаем ведущий слэш: base его уже несёт.
  const rest = path.startsWith('/') ? path.slice(1) : path;
  return `${base}${rest}`;
}

/**
 * Обратная операция: адрес страницы, каким его отдал Astro
 * (`Astro.url.pathname` — он ВКЛЮЧАЕТ базовый путь), → путь от корня САЙТА.
 *
 * Нужна везде, где путь склеивается с `SITE.url`: канонический адрес,
 * hreflang, og:url, хлебные крошки. `SITE.url` уже содержит подпуть, поэтому
 * без этой функции получалось `.../FreimDeploy/FreimDeploy/` — и такой
 * canonical уехал в сборку, пока его никто не проверил. Локально при base '/'
 * ошибка невидима, поэтому её стережёт `src/lib/__tests__/url.test.ts`.
 */
export function sitePath(pathname: string, base = baseWithSlash()): string {
  if (base === '/') return pathname || '/';
  if (pathname === base.slice(0, -1)) return '/';
  if (pathname.startsWith(base)) return `/${pathname.slice(base.length)}`;
  return pathname || '/';
}
