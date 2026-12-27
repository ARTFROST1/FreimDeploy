import { existsSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';

/**
 * Порог входного чанка панели, gzip-байты. 150 КБ = 150 * 1024, число из
 * спеки волны «Скорость и палец»
 * (docs/superpowers/specs/2026-09-07-perf-mobile-design.md, §2.2): до
 * дробления бандла панель ехала одним чанком 485 КБ по проводу, цель волны —
 * не более 150 КБ. Карта `docs/map/ui.md` держит то же число рядом с
 * объяснением, чем оно заперто.
 *
 * Заперто здесь, а не юнит-тестом: юнит-тест, отвечающий по состоянию
 * `ui/dist`, врёт в обе стороны — зелёный на чужой уже собранной директории и
 * красный там, где `dist` просто нет (урок волны переименования,
 * docs — `rename-lessons-locks`). В момент сборки свежий артефакт есть
 * всегда, поэтому проверка стоит здесь, в хуке `closeBundle`.
 */
export const ENTRY_CHUNK_GZIP_LIMIT_BYTES = 150 * 1024;

/**
 * Плагин vite: после сборки панели меряет gzip-размер именно ВХОДНОГО чанка
 * — того файла, на который `<script type="module">` ссылается из
 * `ui/dist/index.html`, а не самый большой файл в `dist/assets` (им может
 * оказаться `charts`-чанк recharts, который на `/login` не едет вовсе).
 * Gzip, а не сырой размер — так бандл отдаёт Caddy (`node:zlib`, без новой
 * зависимости).
 */
export function entryChunkSizeGuard(): Plugin {
  let config: ResolvedConfig;
  return {
    name: 'entry-chunk-size-guard',
    apply: 'build',
    configResolved(resolvedConfig) {
      config = resolvedConfig;
    },
    closeBundle() {
      const outDir = resolve(config.root, config.build.outDir);
      const indexHtmlPath = resolve(outDir, 'index.html');
      // Сборка витрины лендинга (`VITE_BASE`) и превью используют этот же
      // конфиг с другим outDir/root — если index.html не появился здесь,
      // это не сборка панели, проверять нечего.
      if (!existsSync(indexHtmlPath)) return;

      const html = readFileSync(indexHtmlPath, 'utf8');
      const scriptMatch = html.match(/<script[^>]+type="module"[^>]+src="([^"]+)"/);
      if (!scriptMatch) {
        throw new Error(
          `entry-chunk-size-guard: не нашёл <script type="module"> в ${indexHtmlPath}. ` +
            'index.html изменил структуру — проверка не может определить входной чанк, поправь регэксп в ui/vite-plugin-entry-size-guard.ts.',
        );
      }

      const scriptSrc = scriptMatch[1];
      const relPath = scriptSrc.startsWith(config.base)
        ? scriptSrc.slice(config.base.length)
        : scriptSrc.replace(/^\//, '');
      const chunkPath = resolve(outDir, relPath);
      if (!existsSync(chunkPath)) {
        throw new Error(
          `entry-chunk-size-guard: входной чанк ${chunkPath} не найден на диске (ссылка из index.html: ${scriptSrc}).`,
        );
      }

      const gzipSize = gzipSync(readFileSync(chunkPath)).length;
      const gzipKb = (gzipSize / 1024).toFixed(1);
      const limitKb = (ENTRY_CHUNK_GZIP_LIMIT_BYTES / 1024).toFixed(0);

      if (gzipSize > ENTRY_CHUNK_GZIP_LIMIT_BYTES) {
        throw new Error(
          `Входной чанк панели весит ${gzipKb} КБ gzip — больше порога ${limitKb} КБ ` +
            `(${chunkPath}). Порог зафиксирован спекой волны «Скорость и палец» ` +
            '(docs/superpowers/specs/2026-09-07-perf-mobile-design.md, §2.2) и картой docs/map/ui.md. ' +
            'Что делать: проверь новые статические импорты страниц в ui/src/router.tsx ' +
            '(список исключений держит ui/src/lib/__tests__/bundle-split.test.ts) и manualChunks в ui/vite.config.ts — ' +
            'тяжёлая зависимость могла попасть во входной чанк мимо ручных групп.',
        );
      }

      console.log(`[entry-chunk-size-guard] входной чанк: ${gzipKb} КБ gzip (порог ${limitKb} КБ)`);
    },
  };
}
