import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * Каждый ключ реестра, на который ссылается контент, обязан существовать в
 * `src/assets/`.
 *
 * ЗАЧЕМ. Резолвер сознательно не роняет сборку на битой ссылке — контент
 * пишет клиент через портал, и опечатка не должна класть сайт (см.
 * `src/lib/images/resolve.ts`: печатает варнинг и подставляет плейсхолдер).
 * Плата за это — битая ссылка молча доезжает до продакшена серым квадратом,
 * а варнинг тонет в двух тысячах строк лога сборки.
 *
 * Этот тест — вторая половина той сделки: сборка по-прежнему не падает, но
 * прогон тестов падает. Написан после переезда на слои image/slider/gallery
 * (спека 2026-08-11): переименование файлов `NN.webp` → `st-NN.webp` оставило
 * 18 висячих ссылок в `reviews.json`, `categories.json` и `SituationsSection`,
 * и поймал их не тест, а глаз в логе.
 *
 * Читает ИСХОДНИКИ, не `dist/` — работает без предварительной сборки.
 */

const ROOT = path.resolve(process.cwd());
const ASSETS = path.join(ROOT, 'src/assets');

/** Значение поля-картинки: ключ реестра, публичный путь или внешний URL. */
const IMAGE_VALUE = /["']((?:[a-z0-9][a-z0-9._-]*\/)+[a-zA-Z0-9._-]+\.(?:webp|avif|jpe?g|png|svg))["']/g;

/** Файлы, где вообще могут встречаться ключи реестра. */
function contentFiles(): string[] {
  const roots = ['src/content', 'src/components', 'src/config', 'src/pages', 'src/layouts'];
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(json|md|astro|ts)$/.test(name)) out.push(full);
    }
  };
  for (const r of roots) walk(path.join(ROOT, r));
  return out;
}

describe('ключи картинок в контенте', () => {
  it('каждый ключ реестра указывает на существующий файл в src/assets', () => {
    const broken: string[] = [];

    for (const file of contentFiles()) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(IMAGE_VALUE)) {
        const value = match[1];
        // Публичные пути (`/images/…`) и внешние URL реестром не резолвятся:
        // их отдают как есть, файл лежит в public/ или на чужом домене.
        if (value.startsWith('/') || value.includes('://')) continue;
        // Импорты модулей и относительные пути внутри кода — не ключи реестра.
        if (value.startsWith('.') || value.startsWith('src/') || value.startsWith('node_modules')) continue;
        // `assets/img/…` — пространство имён рантайм-загрузчика ассетов
        // (атрибут `data-asset`, см. DeliverySection.astro), а не реестра:
        // тот же файл лежит в реестре под ключом без префикса.
        if (value.startsWith('assets/')) continue;
        if (!existsSync(path.join(ASSETS, value))) {
          broken.push(`${path.relative(ROOT, file)} → ${value}`);
        }
      }
    }

    expect(broken, `битые ключи реестра:\n  ${broken.join('\n  ')}`).toEqual([]);
  });
});
