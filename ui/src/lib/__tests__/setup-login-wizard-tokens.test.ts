import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { ru } from '../../i18n';

/**
 * Drift-guard экранов «вход / установка / мастер проекта» (волна 4).
 *
 * Почему именно эти пять файлов держит отдельный замок, а не общее ревью:
 * `/login`, `/setup` и `/welcome/github` — страницы, которые видит НЕ вошедший
 * человек либо владелец на самом первом экране после входа, а мастер проекта —
 * первое, что он делает после. Ошибка цвета здесь
 * не «некрасиво»: тема у панели тёмная по умолчанию, и нечитаемая строка
 * ошибки на форме входа означает, что владелец не понимает, почему его не
 * пускают.
 *
 * Файлы читаются ТЕКСТОМ: `ui/vitest.config.ts` не поднимает jsdom и берёт
 * только `*.test.ts` (инвариант 5 карты docs/map/ui.md) — импортировать `.tsx`
 * отсюда нельзя. Тот же приём, что у `clipboard.test.ts` и
 * `mutation-error.test.ts`.
 */

const PAGES = resolve(import.meta.dirname, '../../pages');

const GUARDED = [
  'login.tsx',
  'setup.tsx',
  'new-project.tsx',
  'not-found.tsx',
  'welcome-github.tsx',
] as const;

/**
 * Комментарии выбрасываются ДО поиска. Иначе замок ловит сам себя: объяснение
 * «почему здесь `text-status-error`, а не `text-destructive`» содержит имя
 * запрещённого класса, и попытка объяснить правило роняет правило. Читаем
 * ровно код — там, где классы действительно применяются.
 */
function read(file: string): string {
  return readFileSync(resolve(PAGES, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ');
}

/**
 * Классы прямой палитры Tailwind (`text-red-400`, `bg-sky-500/5`, `text-white`
 * и т.п.). Палитра не знает ни о светлой теме, ни о тёмной: подобранный на
 * глаз в одной, такой цвет в другой либо сливается с фоном, либо бьёт по
 * глазам. Единственный источник цвета — токены `packages/ui/src/styles/tokens.css`.
 */
const RAW_PALETTE =
  /\b(?:bg|text|border|ring|shadow|from|via|to|fill|stroke|divide|outline|accent|caret|placeholder|decoration)-(?:zinc|red|sky|emerald|amber|blue|green|yellow|orange|slate|gray|neutral|stone|indigo|violet|purple|pink|rose|teal|cyan|lime|fuchsia|black|white)(?:-\d{2,3})?(?:\/\d{1,3})?\b/g;

describe('экраны входа/установки/мастера — только токены дизайн-системы', () => {
  for (const file of GUARDED) {
    it(`${file} не зовёт прямые цвета Tailwind`, () => {
      const hits = read(file).match(RAW_PALETTE) ?? [];
      expect(hits, `в ${file} остались классы палитры: ${hits.join(', ')}`).toEqual([]);
    });
  }
});

/**
 * `text-destructive` как ЦВЕТ ТЕКСТА — отдельный запрет, а не придирка.
 *
 * В тёмной теме `--destructive` это тёмно-бордовая ЗАЛИВКА (#7f1d1d) для
 * кнопки «Удалить»; пара `bg-destructive` + `text-destructive-foreground`
 * верна и остаётся. Но тем же токеном красили ТЕКСТ, и он давал 1.97:1 к фону
 * панели — «Пароли не совпадают» под полем было физически не прочитать
 * (коммит 76e8b4c). Правильных ответов два, и выбор смысловой:
 *   • `text-status-error` — СОСТОЯНИЕ: не удалось войти, DNS не сошёлся,
 *     конфиг Caddy не применился. Это весь красный на данных пяти экранах.
 *   • `text-destructive-text` — ДЕЙСТВИЕ, которое разрушает: «Удалить»,
 *     «Danger Zone». На экранах входа и установки таких действий нет вовсе.
 */
describe('красный текст — состояние, а не разрушающее действие', () => {
  for (const file of GUARDED) {
    it(`${file} не красит текст и рамку токеном заливки \`destructive\``, () => {
      const source = read(file);
      // `bg-destructive`/`text-destructive-foreground` разрешены — это канон
      // shadcn для кнопки. Ловим ровно текстовые и рамочные вызовы заливки.
      const forbidden =
        /\b(?:text-destructive|border-destructive|bg-destructive\/)(?!-foreground|-text)\b/g;
      const hits = source.match(forbidden) ?? [];
      expect(hits, `в ${file}: ${hits.join(', ')}`).toEqual([]);
    });
  }
});

/**
 * Речь интерфейса — русская. Технические термины владелец оставил
 * английскими сознательно (`Build`, `Root Directory`, `Output Directory`,
 * `Personal Access Token`, `worker`) — они читаются как родные, и «Выкладка»
 * вместо `Sync` добавляет трения. Ловим не термины, а ФРАЗЫ: подсказка и
 * плейсхолдер целыми английскими предложениями — это недоделанный перевод.
 *
 * **Волна 5 унесла подписи в `ui/src/i18n/`, и правило переехало вместе с
 * ними.** Тест, который ищет строку только в `.tsx`, после извлечения отвечает
 * «строки нет» и на настоящем удалении, и на переезде в словарь — то есть
 * врёт в обе стороны. Поэтому запрет проверяется на ОБЕИХ половинах: и в
 * исходнике страницы, и в склеенном словаре, куда её подписи теперь ведут.
 */
const WIZARD_TEXT = read('new-project.tsx') + '\n' + JSON.stringify(ru);

describe('подписи мастера — по-русски', () => {
  it('в мастере (страница + словарь) нет английских фраз-подсказок', () => {
    for (const phrase of [
      'Leave empty to use repository root',
      'Set if your app is in a subdirectory',
      'Useful for monorepos',
      'Danger Zone',
    ]) {
      expect(WIZARD_TEXT, `осталась английская подпись: ${phrase}`).not.toContain(phrase);
    }
  });

  it('хлебные крошки называют раздел так же, как боковое меню', () => {
    // «Dashboard» не существовало нигде, кроме этой строки: в `sidebar.tsx`
    // тот же маршрут `/` подписан «Обзор». Сама подпись живёт в словаре, а
    // страница обязана ходить именно за ней, а не за своей копией.
    expect(WIZARD_TEXT).not.toContain('Dashboard /');
    expect(ru.wizardBreadcrumb).toBe('Обзор / Новый проект');
    expect(read('new-project.tsx')).toContain("t('wizardBreadcrumb')");
  });
});
