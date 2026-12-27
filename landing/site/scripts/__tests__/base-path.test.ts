/**
 * Страж базового пути в СОБРАННОМ сайте.
 *
 * ЗАЧЕМ. Сайт отдаётся с подпутём (`base: '/FreimDeploy'`), а Astro не
 * переписывает `href` в разметке — их прогоняет через `url()` разработчик.
 * Забытый вызов виден только на боевом хосте: локально при `base: '/'` ссылка
 * выглядит правильной, и в дев-режиме тоже. Так уехали в сборку хлебные
 * крошки («Главная» вела на корень ДОМЕНА), карточки «другие документы» на
 * правовых страницах и всё меню на 404 — то есть ровно те места, куда попадают
 * по чужой ссылке и откуда уходят навсегда.
 *
 * Читаем `dist/`, а не исходники: `url()` можно забыть в компоненте, обойти
 * через переменную или получить готовый путь из конфига — важно, что в
 * итоговом HTML не осталось внутреннего адреса без базы.
 *
 * Отдельно — веб-манифест: он не HTML, глазами его не открывают, и состоит он
 * ИЗ ОДНИХ путей. Пока он лежал статикой в `public/`, все они были написаны от
 * корня — то есть каждая иконка приложения отдавала 404, молча. Поэтому
 * `site.webmanifest` теперь генерируется (`src/pages/site.webmanifest.ts`) и
 * проверяется здесь же.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DIST = resolve(process.cwd(), 'dist');
const BASE = '/FreimDeploy/';

/**
 * Страницы, где внутренние адреса — не навигация.
 *
 * `ui-kit` — витрина компонентов (noindex, вне карты сайта): её ссылки заданы
 * пропсами как ПРИМЕРЫ («/?page=2» для пагинации), а не как переходы.
 * `demo` — отдельное приложение со своей базой (`VITE_BASE`), его адреса
 * ставит vite, а не `url()`.
 */
const SKIP = ['/ui-kit/', '/demo/'];

function htmlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return htmlFiles(full);
    return name.endsWith('.html') ? [full] : [];
  });
}

describe('базовый путь в сборке', () => {
  const pages = htmlFiles(DIST)
    .map((file) => ({ file, route: `/${file.slice(DIST.length + 1)}` }))
    .filter(({ route }) => !SKIP.some((skip) => route.includes(skip)));

  it('сборка вообще есть — иначе тест ничего не стережёт', () => {
    expect(pages.length).toBeGreaterThan(3);
  });

  it('в веб-манифесте все пути с базой', () => {
    const manifest = JSON.parse(readFileSync(join(DIST, 'site.webmanifest'), 'utf8'));
    const paths = [
      manifest.start_url,
      manifest.scope,
      ...manifest.icons.map((icon: { src: string }) => icon.src),
    ];
    const bad = paths.filter((value: string) => !value.startsWith(BASE));
    expect(bad, `пути манифеста без базы «${BASE}»:\n  ${bad.join('\n  ')}`).toEqual([]);
  });

  it('ни один внутренний адрес не написан от корня домена', () => {
    const bad: string[] = [];
    for (const { file, route } of pages) {
      const html = readFileSync(file, 'utf8');
      // `href`/`src`, начинающиеся со слэша, но не с базы. Протоколы,
      // относительные пути и якоря сюда не попадают по построению.
      for (const m of html.matchAll(/(?:href|src)="(\/(?!\/)[^"]*)"/g)) {
        const value = m[1]!;
        if (!value.startsWith(BASE)) bad.push(`${route} → ${value}`);
      }
    }
    expect(
      [...new Set(bad)].sort(),
      `внутренние адреса без базы «${BASE}»:\n  ${[...new Set(bad)].sort().join('\n  ')}`,
    ).toEqual([]);
  });
});
