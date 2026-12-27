import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок на два места, где контракт темы РАЗМНОЖЕН по необходимости.
 *
 * 1. Первая краска. `index.html` обеих точек входа несёт синхронный скрипт,
 *    который ставит класс `dark` ДО первого кадра. Импортировать сюда
 *    `use-theme.ts` нельзя — модуль приедет вместе с бандлом, то есть после
 *    первой краски, ровно та вспышка, ради которой скрипт и написан. Значит
 *    ключ хранилища и дефолт приложения существуют в двух копиях, и разъехаться
 *    им нельзя молча: рассинхрон даёт не падение, а мигание чёрным на светлой
 *    теме — то, что глазами ловится, а тестом до сих пор не ловилось.
 *
 * 2. `--destructive-text`. До волны 4 текст разрушающего действия красился
 *    `text-destructive`, а в тёмной теме `--destructive` — это тёмно-бордовая
 *    ЗАЛИВКА (#7f1d1d): 1.97:1 к фону панели. Тема тёмная по умолчанию,
 *    поэтому «Пароли не совпадают» и иконки удаления были нечитаемы у всех.
 *    Тест держит сам токен; за тем, чтобы страницы звали его, а не старый,
 *    следит `destructive-text-usage.test.ts`.
 */

const REPO = resolve(import.meta.dirname, '../../../..');
const PANEL_HTML = readFileSync(resolve(REPO, 'ui/index.html'), 'utf8');
const PORTAL_HTML = readFileSync(resolve(REPO, 'client-portal/frontend/index.html'), 'utf8');
const USE_THEME = readFileSync(resolve(REPO, 'packages/ui/src/hooks/use-theme.ts'), 'utf8');
const TOKENS = readFileSync(resolve(REPO, 'packages/ui/src/styles/tokens.css'), 'utf8');
const PANEL_MAIN = readFileSync(resolve(REPO, 'ui/src/main.tsx'), 'utf8');
const PORTAL_MAIN = readFileSync(resolve(REPO, 'client-portal/frontend/src/main.tsx'), 'utf8');

/** Ключ localStorage из живого модуля темы, а не из константы теста. */
function storageKeyFromModule(): string {
  const match = /const STORAGE_KEY = '([^']+)'/.exec(USE_THEME);
  expect(match, 'use-theme.ts должен объявлять STORAGE_KEY строковым литералом').not.toBeNull();
  // Второй `!` не лишний: `noUncheckedIndexedAccess` типизирует ЛЮБОЙ элемент
  // массива как `| undefined`, и без него `pnpm typecheck` красный (проверка
  // группы делается строкой выше, тут ровно снятие `undefined`).
  return match![1]!;
}

/**
 * Дефолт приложения из живого `initTheme(...)` в entry-файле.
 *
 * Комментарии вырезаются, и это не перестраховка: `main.tsx` портала объясняет
 * свой светлый дефолт фразой «в отличие от панели — initTheme('dark')», и
 * наивный regex вытаскивал из портала именно `dark`. Тест на этом и упал при
 * написании — то есть ровно та ошибка, ради ловли которой он существует,
 * сначала завелась в нём самом.
 */
function defaultThemeFromEntry(main: string): string {
  const code = main.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const match = /initTheme\('([^']+)'\)/.exec(code);
  expect(match, 'entry-файл должен звать initTheme со строковым литералом').not.toBeNull();
  return match![1]!;
}

describe('первая краска темы: index.html не спорит с use-theme.ts', () => {
  const cases = [
    { name: 'панель', html: PANEL_HTML, main: PANEL_MAIN },
    { name: 'портал', html: PORTAL_HTML, main: PORTAL_MAIN },
  ];

  for (const { name, html, main } of cases) {
    describe(name, () => {
      it('ставит класс темы скриптом, а не зашитым атрибутом на <html>', () => {
        // Зашитый класс — это и есть баг: он врёт всем, кто выбрал другую тему.
        expect(html).not.toMatch(/<html[^>]*class=/);
        expect(html).toMatch(/document\.documentElement\.classList/);
      });

      it('читает тот же ключ хранилища, что и use-theme.ts', () => {
        expect(html).toContain(`getItem('${storageKeyFromModule()}')`);
      });

      it('падает на тот же дефолт, что initTheme в entry-файле', () => {
        const fallback = /:\s*'(dark|light|system)';/.exec(html);
        expect(fallback, 'скрипт первой краски должен иметь литеральный дефолт').not.toBeNull();
        expect(fallback![1]).toBe(defaultThemeFromEntry(main));
      });

      it('знает про режим system, иначе «Системная» мигала бы при каждой загрузке', () => {
        expect(html).toContain('prefers-color-scheme: dark');
      });

      it('переживает недоступный localStorage (приватный режим, запрет cookie)', () => {
        expect(html).toMatch(/try\s*\{[\s\S]*catch/);
      });

      it('скрипт синхронный: defer/async вернули бы вспышку', () => {
        const tag = /<script(?![^>]*src=)[^>]*>/.exec(html);
        expect(tag).not.toBeNull();
        expect(tag![0]).not.toMatch(/\b(defer|async|type="module")\b/);
      });
    });
  }
});

describe('--destructive-text: текст разрушающего действия читается в обеих темах', () => {
  it('объявлен и в светлой шкале, и в тёмной', () => {
    const light = TOKENS.slice(TOKENS.indexOf(':root,'), TOKENS.indexOf('.dark {'));
    const dark = TOKENS.slice(TOKENS.indexOf('.dark {'), TOKENS.indexOf('@theme inline'));
    expect(light).toMatch(/--destructive-text:/);
    expect(dark).toMatch(/--destructive-text:/);
  });

  it('в тёмной теме отличается от заливки --destructive — иначе токен бессмыслен', () => {
    const dark = TOKENS.slice(TOKENS.indexOf('.dark {'), TOKENS.indexOf('@theme inline'));
    const fill = /--destructive:\s*(#[0-9a-f]{6})/i.exec(dark)?.[1];
    const text = /--destructive-text:\s*(#[0-9a-f]{6})/i.exec(dark)?.[1];
    expect(fill).toBeTruthy();
    expect(text).toBeTruthy();
    expect(text).not.toBe(fill);
  });

  it('проброшен в Tailwind — без @theme inline класса text-destructive-text не существует', () => {
    expect(TOKENS).toMatch(/--color-destructive-text:\s*var\(--destructive-text\)/);
  });

  it('.light — тот же селектор, что :root, а не вторая копия палитры', () => {
    expect(TOKENS).toMatch(/:root,\s*\n\.light\s*\{/);
    // Вторая копия разъедется на первой правке, поэтому блок `.light {` в
    // файле обязан быть ровно один — тот, что делит тело с `:root`.
    expect(TOKENS.match(/^\.light\s*\{/gm) ?? []).toHaveLength(1);
  });
});
