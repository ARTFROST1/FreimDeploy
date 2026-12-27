/**
 * Фирменный набор существует в ОДНОМ экземпляре — `assets/brand/`.
 *
 * ЗАЧЕМ. Знак и обложка нужны трём фронтам сразу: панели (`ui/`),
 * лендингу (`landing/site/`) и — через тарбол — серверам клиентов. Панель
 * копий не делает вовсе: `ui/vite.config.ts` объявляет `assets/brand`
 * своим `publicDir` и раздаёт оригиналы. У Astro так нельзя — `public/`
 * ровно один, и лендингу приходится держать копию.
 *
 * Копия разъезжается молча. Никто не открывает favicon, чтобы сверить его с
 * оригиналом; поправят знак в наборе — и на сайте ещё месяцами живёт прежний,
 * причём выглядит он совершенно нормально, просто это другой логотип. Поэтому
 * копии сверяются побайтно, и тест живёт В КОРНЕВОМ наборе: у лендинга свой
 * vitest, который не запускает ни `pnpm test`, ни один workflow
 * (`docs/map/landing.md`, инвариант 7), — там этот страж молчал бы ровно в тот
 * момент, когда нужен.
 *
 * Иконки лендинга в список НЕ входят: они не копии, а производные — весь
 * набор (вкладка, .ico, apple-touch, PWA, логотип для Schema.org) собирает
 * `npm run build:icons` из мастера `landing/site/design/logo-master.svg`.
 * Стережётся здесь сам мастер: он обязан быть тем же знаком, что в наборе.
 * Разойдётся — иконки соберутся из чужого вектора, и никто этого не заметит:
 * они собираются командой, которую запускают раз в полгода.
 */
import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * Копия → оригинал. Пути от корня монорепы.
 *
 * Добавляешь фирменный файл на лендинг — копируй сюда строку, а не «просто
 * положи файл»: файл без строки в этой таблице никем не стережётся.
 */
const COPIES: ReadonlyArray<readonly [copy: string, source: string]> = [
  ['landing/site/design/logo-master.svg', 'assets/brand/logo-mark.svg'],
  ['landing/site/public/og/og-card.jpg', 'assets/brand/og-card.jpg'],
];

const sha = (rel: string) =>
  createHash('sha256')
    .update(readFileSync(path.join(ROOT, rel)))
    .digest('hex');

describe('фирменные ассеты: копия равна оригиналу', () => {
  it('все перечисленные файлы существуют', () => {
    const missing = COPIES.flat().filter((rel) => !existsSync(path.join(ROOT, rel)));
    expect(missing, `нет файлов:\n  ${missing.join('\n  ')}`).toEqual([]);
  });

  it.each(COPIES)('%s побайтно равен %s', (copy, source) => {
    expect(sha(copy), `${copy} разошёлся с ${source} — обнови копию: cp ${source} ${copy}`).toBe(
      sha(source),
    );
  });
});
