import { readFileSync, readdirSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Drift-guard волны 4: `--destructive` — это ЗАЛИВКА, и текстом её быть не
 * может.
 *
 * В тёмной теме (а она у панели по умолчанию) `--destructive` — тёмно-бордовый
 * #7f1d1d: фон кнопки «Удалить», на котором лежит светлый
 * `--destructive-foreground`. Пока тем же токеном красили ТЕКСТ, подписи под
 * полями, иконки корзины и «Пароли не совпадают» давали 1.97:1 к фону панели —
 * то есть были нечитаемы у всех и всегда. В светлой теме значения совпадают,
 * поэтому за глаз дефект не цеплялся: посмотреть на панель в светлой теме и
 * успокоиться было достаточно, чтобы его не увидеть.
 *
 * Правило, за которым следит тест:
 *   • `bg-destructive` + `text-destructive-foreground` — ЗАЛИВКА, законно;
 *   • `text-destructive-text` / `border-destructive-text` — ТЕКСТ и РАМКА
 *     разрушающего ДЕЙСТВИЯ (иконка корзины, Danger Zone, отказ формы);
 *   • `text-status-error` — СОСТОЯНИЕ («деплой упал», «сертификат не
 *     выпустился»). Красная корзина не означает, что что-то сломалось,
 *     поэтому смыслы разведены, а не слиты в один токен.
 * Голый `text-`/`border-`/`ring-destructive` не значит ничего из трёх и
 * запрещён.
 *
 * ЗОНА СКАНА. Сейчас это пакет примитивов и компоненты панели — то, что
 * прокатано волной 4. `ui/src/pages/**` и `client-portal/frontend/src/**`
 * едут в той же волне соседними агентами; когда их правки сольются, сюда
 * добавляются два пути в `ROOTS`, и замок закрывается на оба фронта целиком.
 * Держать их здесь ДО слияния нельзя: тест был бы красным на чужой,
 * незаконченной работе, и первое, что с ним сделали бы, — отключили.
 */

const REPO = resolve(import.meta.dirname, '../../../..');

const ROOTS = ['packages/ui/src', 'ui/src/components', 'ui/src/lib'];

/**
 * Свойства, для которых `--destructive` — неверный токен. `bg-` тут намеренно
 * НЕТ: заливка — законное и единственное правильное применение.
 */
const BANNED =
  /(?:^|[\s'"`:[])((?:[a-z-]+:)*(?:text|border|ring|outline|decoration|fill|stroke)-destructive)(?![-\w])/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules' || entry === 'dist') continue;
      walk(full, out);
      continue;
    }
    if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

/**
 * Комментарии вырезаются: этот же файл и соседи ОБЪЯСНЯЮТ дефект словами
 * «раньше здесь стоял `text-destructive`», и наивный скан ловил бы объяснение
 * вместо кода — ровно та ошибка, от которой тест и защищает.
 */
function code(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('--destructive не красит текст (волна 4)', () => {
  const files = ROOTS.flatMap((root) => walk(resolve(REPO, root)));

  it('зона скана не пуста — иначе тест зелёный по недосмотру', () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it('ни один файл зоны не красит текст, рамку или кольцо токеном заливки', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const lines = code(readFileSync(file, 'utf8')).split('\n');
      lines.forEach((line, i) => {
        const hit = BANNED.exec(line);
        if (hit) offenders.push(`${relative(REPO, file)}:${i + 1} — ${hit[1]}`);
      });
    }
    expect(
      offenders,
      'используй text-destructive-text (действие) или text-status-error (состояние)',
    ).toEqual([]);
  });

  it('пара заливки осталась нетронутой — иначе кнопка «Удалить» станет невидимой', () => {
    const button = readFileSync(resolve(REPO, 'packages/ui/src/components/ui/button.tsx'), 'utf8');
    const badge = readFileSync(resolve(REPO, 'packages/ui/src/components/ui/badge.tsx'), 'utf8');
    expect(button).toContain('bg-destructive text-destructive-foreground');
    expect(badge).toContain('bg-destructive text-destructive-foreground');
  });

  it('сам регексп ловит то, ради чего написан', () => {
    // Дореформенные строки — как они выглядели в alert.tsx и env-var-editor.tsx.
    expect(BANNED.test("'border-destructive/50 text-destructive dark:border-destructive'")).toBe(
      true,
    );
    expect(BANNED.test('className="text-muted-foreground hover:text-destructive"')).toBe(true);
    expect(BANNED.test("'border-destructive focus-visible:ring-destructive/40'")).toBe(true);
    // …и не ловит законное.
    expect(BANNED.test("'bg-destructive text-destructive-foreground'")).toBe(false);
    expect(BANNED.test("'text-destructive-text border-destructive-text/50'")).toBe(false);
    expect(BANNED.test("'bg-destructive/10 border-status-error'")).toBe(false);
  });
});
