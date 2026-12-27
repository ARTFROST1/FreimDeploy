import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * Drift-guard страниц панели по цвету — тот же приём, что у
 * `confirm-wiring.test.ts` и `mutation-error.test.ts`: jsdom не поднимается
 * (инвариант 5 карты docs/map/ui.md), поэтому `.tsx` читается текстом.
 *
 * Держит две правки волны 4.
 *
 * 1. **`text-destructive` как ЦВЕТ ТЕКСТА — дефект.** В тёмной теме
 *    `--destructive` это тёмно-бордовая ЗАЛИВКА (#7f1d1d) для кнопки
 *    «Удалить»: пара `bg-destructive` + `text-destructive-foreground` верна и
 *    правилом не трогается. А как текст тот же токен давал 1.97:1 к фону — в
 *    теме, которая у панели стоит ПО УМОЛЧАНИЮ, «Пароли не совпадают» и
 *    иконку корзины было физически не прочитать. Замена выбирается ПО СМЫСЛУ,
 *    и потому её нельзя ни сделать, ни проверить греп-заменой:
 *    `--destructive-text` — про ДЕЙСТВИЕ, которое разрушает (корзина, «Опасная
 *    зона», ошибка валидации), `--status-error` — про СОСТОЯНИЕ, что-то
 *    сломалось («деплой упал», «сертификат не выпустился»). Тест ловит только
 *    возврат к старому токену; за смыслом по-прежнему следит ревью.
 *
 * 2. **Палитра Tailwind вместо токенов.** У панели две темы, и `text-red-400`
 *    выбирает цвет ровно для одной из них: на белой карточке он даёт ~2.5:1.
 *    Исключения существуют, но их ровно два, и оба объяснены комментарием в
 *    коде — список ниже.
 *
 * Область — `ui/src/pages/**`. `ui/src/components/**` сюда НЕ входит: у него
 * своя пачка нарушений (`env-var-editor.tsx`, `github-token-banner.tsx`,
 * `project-addresses.tsx`, тёмные терминалы `deploy-log.tsx`/`log-viewer.tsx`),
 * и правило для него стоит писать вместе с их разбором, а не расширять этот
 * тест наугад.
 */

const PAGES = resolve(import.meta.dirname, '../../pages');

/**
 * Страницы, до которых правило ещё не доехало.
 *
 * Прецедент — список исключений в `clipboard.test.ts`: он тоже стоял поимённо
 * ровно потому, что перечисленные файлы принадлежали параллельным сессиям
 * волны, и опустел, когда те влились.
 *
 * **Список опустел при слиянии волны 4** (`login.tsx`, `setup.tsx`,
 * `new-project.tsx`, `not-found.tsx` приехали из ветки соседнего агента и
 * правилу подчиняются). Пустым он и остаётся: заполнить его снова — значит
 * выдать разрешение писать по-старому. Правило теперь накрывает ВСЕ страницы
 * панели без изъятий.
 */
const NOT_YET_CONVERTED: string[] = [];

/**
 * Законные исключения из правила «только токены» — каждое объяснено
 * комментарием в самом файле.
 *
 * - `project-logs.tsx` — пустая панель терминала. Она стоит на месте
 *   `DeployLog`/`LogViewer`, а те фиксированно тёмные в ОБЕИХ темах; перевод
 *   на `bg-card` дал бы в светлой теме белый прямоугольник рядом с чёрным
 *   терминалом соседней вкладки.
 * - Информационный бейдж (`sky`) — «просто сведение», не успех и не ошибка:
 *   `profile: guest`, «перед деплоем», «это устройство». Нейтрального токена
 *   в `packages/ui/src/styles/tokens.css` нет, `--link` закреплён за ссылками,
 *   `--status-*` — за состояниями. Заведут `--status-info` — исключение уходит
 *   вместе с этими пятью местами.
 *
 *   `server-settings.tsx` (задача 3.4, ИА панели) — тот же бейдж `profile:
 *   guest`, перенесённый дословно из шапки `ServerCard` в `servers.tsx` на
 *   вкладку «Настройки» страницы сервера. Финальное ревью 2026-09-06:
 *   бейдж остался на ОБЕИХ страницах — карточка списка (`servers.tsx`) его
 *   не потеряла, вопреки более раннему плану задачи 3.5, — так что оба
 *   исключения постоянные и снимутся только вместе с самим бейджем.
 */
const PALETTE_EXCEPTIONS: Record<string, RegExp[]> = {
  'project-logs.tsx': [/^(bg|text|border)-zinc-\d{2,3}$/],
  'servers.tsx': [/^(bg|text)-sky-\d{2,3}$/],
  'backups.tsx': [/^(bg|text)-sky-\d{2,3}$/],
  'security.tsx': [/^(bg|text)-sky-\d{2,3}$/],
  'project-overview.tsx': [/^(bg|text)-sky-\d{2,3}$/],
  'server-settings.tsx': [/^(bg|text)-sky-\d{2,3}$/],
};

const PALETTE_FAMILIES =
  'gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';
const PALETTE_RE = new RegExp(
  `\\b(?:bg|text|border|ring|from|via|to|fill|stroke|outline|divide|decoration|placeholder|caret|accent|shadow)-(?:${PALETTE_FAMILIES})-\\d{2,3}\\b`,
  'g',
);

/** Комментарии не в счёт: они как раз объясняют, почему старого класса нет. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function pageFiles(): string[] {
  return readdirSync(PAGES, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.tsx'))
    .map((e) => e.name)
    .filter((name) => !NOT_YET_CONVERTED.includes(name))
    .sort();
}

function body(name: string): string {
  return stripComments(readFileSync(join(PAGES, name), 'utf8'));
}

describe('волна 4: цвет на страницах панели берётся из токенов', () => {
  it('в зоне проверки есть страницы (иначе тест зелен впустую)', () => {
    expect(pageFiles().length).toBeGreaterThan(10);
  });

  it('`text-destructive`/`border-destructive` как цвет текста и рамки не встречается', () => {
    // Суффиксы `-foreground` (на заливке) и `-text` (новый токен) законны, и
    // граница слова их не отсекает — отсекает явный «дальше не дефис».
    const bad = /\b(?:text|border)-destructive(?![-\w])/;
    const offenders = pageFiles().filter((name) => bad.test(body(name)));
    expect(offenders).toEqual([]);
  });

  it('«Danger Zone» переведена — интерфейс панели по-русски', () => {
    const offenders = pageFiles().filter((name) => /Danger\s+Zone/i.test(body(name)));
    expect(offenders).toEqual([]);
  });

  it('палитровых классов Tailwind нет — кроме шести объяснённых исключений', () => {
    const offenders: string[] = [];
    for (const name of pageFiles()) {
      const allowed = PALETTE_EXCEPTIONS[name] ?? [];
      for (const hit of body(name).match(PALETTE_RE) ?? []) {
        if (allowed.some((re) => re.test(hit))) continue;
        offenders.push(`${relative(PAGES, join(PAGES, name))}: ${hit}`);
      }
    }
    expect([...new Set(offenders)].sort()).toEqual([]);
  });
});
