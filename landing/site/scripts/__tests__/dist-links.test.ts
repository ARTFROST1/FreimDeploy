/**
 * Ни одна внутренняя ссылка собранного сайта не ведёт в никуда.
 *
 * ЗАЧЕМ. Битая внутренняя ссылка не роняет ни сборку, ни typecheck, ни
 * smoke — она просто отдаёт 404 у посетителя. Хуже всего с тем, что человек
 * не открывает руками: `favicon.ico` и `apple-touch-icon.png` стояли в шапке
 * КАЖДОЙ страницы, а файлов не существовало; `logo.png` из
 * Organization-схемы (логотип в выдаче Google) не существовал тоже;
 * `og/og-home.jpg` не существовал, и ссылка на сайт приходила в мессенджер
 * голой. Три разных промаха одного класса, все прожили до продакшена.
 *
 * КАК. Читаем `dist/`, собираем `href`/`src`, начинающиеся с базы, плюс
 * абсолютные адреса своего же сайта из `content=""` (там живут og:image и
 * twitter:image), и требуем, чтобы каждому соответствовал файл: адрес с
 * расширением — сам файл, адрес-каталог — его `index.html`.
 *
 * ВИТРИНА. `dist/demo/` не проверяется: её адреса ставит vite, у неё
 * своя база и свой граф ассетов, а в `dist/` она попадает отдельным шагом
 * (`npm run build:demo`) — требовать её здесь значило бы валить тест на
 * обычной сборке. Её собственный страж — `scripts/__tests__/demo-routes.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SITE } from '../../src/config/site';

const DIST = resolve(process.cwd(), 'dist');
const BASE = '/FreimDeploy/';

/**
 * Адреса, которым файла в `dist/` не положено.
 *
 * `demo/` — витрина панели: её кладёт отдельный шаг (`npm run build:demo`), и
 * на обычной сборке её нет. `404/` — канонический адрес самой 404-страницы:
 * она отдаётся файлом `404.html` на любой несуществующий путь, и маршрута
 * `/404/` у неё нет по построению.
 */
const ALLOWED_MISSING = [`${BASE}demo/`, `${BASE}404/`];

function htmlFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'demo' ? [] : htmlFiles(full);
    return name.endsWith('.html') ? [full] : [];
  });
}

/** Адрес сайта → файл в `dist/`, который обязан по нему отдаться. */
function targetOf(href: string): string {
  const path = href.slice(BASE.length).split('#')[0]!.split('?')[0]!;
  if (!path) return join(DIST, 'index.html');
  // Каталог (со слэшем или без расширения) отдаётся своим index.html.
  // Расширение ищем в ПОСЛЕДНЕМ сегменте и без ограничения длины: у
  // `site.webmanifest` оно из одиннадцати букв, и по короткому шаблону файл
  // выглядел бы каталогом.
  const isFile = path.split('/').pop()!.includes('.');
  return isFile ? join(DIST, path) : join(DIST, path, 'index.html');
}

describe('внутренние ссылки сборки', () => {
  const pages = htmlFiles(DIST);

  it('сборка вообще есть — иначе тест ничего не стережёт', () => {
    expect(pages.length).toBeGreaterThan(3);
  });

  it('каждая внутренняя ссылка ведёт в существующий файл', () => {
    const broken = new Set<string>();
    for (const file of pages) {
      const html = readFileSync(file, 'utf8');
      const route = `/${file.slice(DIST.length + 1)}`;
      const hrefs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]!);
      const contents = [...html.matchAll(/content="([^"]+)"/g)]
        .map((m) => m[1]!)
        .filter((value) => value.startsWith(SITE.url))
        .map((value) => value.slice(SITE.url.length) || '/')
        .map((path) => (path.startsWith('/') ? BASE.slice(0, -1) + path : path));

      for (const href of [...hrefs, ...contents]) {
        if (!href.startsWith(BASE)) continue; // внешнее, якорь, mailto — не наша забота
        if (ALLOWED_MISSING.some((prefix) => href.startsWith(prefix))) continue;
        const target = targetOf(href);
        if (!existsSync(target)) broken.add(`${route} → ${href}`);
      }
    }
    expect(
      [...broken].sort(),
      `ссылки в никуда:\n  ${[...broken].sort().join('\n  ')}`,
    ).toEqual([]);
  });
});
