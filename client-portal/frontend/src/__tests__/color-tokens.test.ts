import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Drift-guard цветовой дисциплины фронта портала (минорный долг финального
 * ревью редизайна, 2026-09-03). Экраны читаются из исходников через fs, БЕЗ
 * импорта .tsx — конвенция фронт-тестов портала (инвариант 1 карты
 * docs/map/portal.md); образец — label-signals.test.ts.
 *
 * Стережёт три правила, каждое из которых ломается «безобидной» правкой и
 * ни одно из которых не видно ни типам, ни сборке — только глазам, и только
 * в той теме, которую разработчик сейчас не включил:
 *
 * 1. `text-destructive`/`border-destructive` КАК ЦВЕТ ТЕКСТА. `--destructive`
 *    в тёмной теме — это тёмно-бордовая ЗАЛИВКА (#7f1d1d), и текстом она
 *    даёт 1.97:1 к фону. Портал стартует светлым, где значения совпадают,
 *    поэтому дефект здесь ещё тише, чем в панели: он появляется только
 *    у клиента, переключившего тему. Правильные токены — `--destructive-text`
 *    (разрушающее ДЕЙСТВИЕ) и `--status-error` (сломавшееся СОСТОЯНИЕ);
 *    правило выбора записано комментариями в packages/ui/src/styles/tokens.css.
 *    `bg-destructive` + `text-destructive-foreground` (заливка кнопки/бэйджа)
 *    и `variant="destructive"` — законны и под запрет не попадают.
 *
 * 2. Палитровые классы Tailwind (`text-red-600`, `bg-gray-100`, …). Они не
 *    знают о теме вовсе: цвет застывает тем, каким его набрали. Весь фронт
 *    портала живёт на токенах @fd/uikit (карта docs/map/portal.md,
 *    «Дизайн-система»).
 *
 * 3. `catalog.css` — сознательное исключение из Tailwind, но НЕ из токенов:
 *    там разрешены только `var(--color-*)`, без hex-констант. Иначе
 *    единственный не-Tailwind файл портала перестанет работать в тёмной теме,
 *    и заметить это будет некому.
 */
const SRC = new URL('../', import.meta.url);
const read = (rel: string) => readFileSync(new URL(rel, SRC), 'utf8');

/** Все .tsx-экраны фронта — список не хардкодим: новый экран обязан попасть
 *  под правило сам, без правки этого теста. */
const screens = readdirSync(fileURLToPath(SRC))
  .filter((f) => f.endsWith('.tsx'))
  .sort();

describe('цветовая дисциплина фронта портала', () => {
  it('экраны есть и они найдены (иначе тест «зелен» ни на чём)', () => {
    expect(screens.length).toBeGreaterThan(10);
  });

  it('`--destructive` не используется как цвет текста или рамки', () => {
    for (const screen of screens) {
      const src = read(screen);
      // Отрицательный просмотр вперёд на `-`: `text-destructive-text` и
      // `text-destructive-foreground` — законные токены, а не эта ошибка.
      expect(src, `${screen}: text-destructive как цвет текста`).not.toMatch(
        /\btext-destructive(?![\w-])/,
      );
      expect(src, `${screen}: border-destructive`).not.toMatch(/\bborder-destructive(?![\w-])/);
      expect(src, `${screen}: ring-destructive`).not.toMatch(/\bring-destructive(?![\w-])/);
    }
  });

  it('палитровых классов Tailwind нет — только токены темы', () => {
    const palette =
      /\b(?:bg|text|border|ring|from|via|to|outline|decoration|shadow|fill|stroke|accent|caret|divide|placeholder)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/;
    for (const screen of screens) {
      expect(read(screen), `${screen}: палитровый класс вместо токена`).not.toMatch(palette);
    }
  });

  it('catalog.css держится на токенах, а не на hex-константах', () => {
    const css = read('catalog.css');
    // Комментарии выкидываем: в них hex цитируются как «было» (история
    // TinaCMS-эры), и запрещать их незачем.
    const code = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(code).toMatch(/var\(--color-/);
  });

  it('кольцо фокуса плитки медиа-полосы переживает выделение', () => {
    // Правило `.fd-media-tile--selected` объявляет `outline`, а авторский
    // `outline` бьёт UA-кольцо фокуса независимо от специфичности: без
    // СВОЕГО `:focus-visible` выделенная плитка теряла фокус из виду
    // целиком. Специфичность (0,2,0) против (0,1,0) — порядок в файле не
    // важен, но правило обязано существовать.
    expect(read('catalog.css')).toMatch(/\.fd-media-tile:focus-visible\s*\{[^}]*outline:/);
  });
});
