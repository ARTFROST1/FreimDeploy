import { readFileSync, readdirSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ru } from '../../i18n';

/**
 * Замок волны 5 для зоны `ui/src/components/**`: подписи живут в словаре, а
 * ДАННЫЕ, которые на подписи похожи, — не живут.
 *
 * Две половины, и вторая важнее первой.
 *
 * 1. **В разметке компонентов не остаётся подписей.** Строка, набранная прямо
 *    в `.tsx`, — это подпись, которую при следующей правке текста будут искать
 *    грепом по всему `ui/src`, а найдут не всю. Проверяется по кириллице: она
 *    в этой зоне бывает только в человеческой речи.
 *
 * 2. **Строки, по которым панель ПАРСИТ логи, в словарь не уехали.**
 *    `ui/src/lib/deploy-log-sources.ts` раскладывает уже СОХРАНЁННЫЙ
 *    `deployment_logs` на «сборку» и «платформу», узнавая шаг по подписи,
 *    которую пайплайн когда-то напечатал в лог (`Installing dependencies`,
 *    `Building release`). Это не подпись интерфейса, а маркер в чужих данных:
 *    попади он в словарь — и однажды его «переведут» вместе с остальными,
 *    после чего вывод сборки уедет во вкладку «Платформа» на КАЖДОМ уже
 *    сохранённом деплое всех живых установок. Молча: ни ошибки, ни красного
 *    теста, просто логи не в той вкладке.
 *
 * Тот же класс дефекта волна 4 уже чинила рядом — в `log-viewer.tsx` цвет
 * уровня выбирался сравнением со строкой CSS-класса. Правило общее: если со
 * строкой СРАВНИВАЮТ или по ней ПАРСЯТ, она не подпись.
 */

const REPO = resolve(import.meta.dirname, '../../../..');
const COMPONENTS = resolve(REPO, 'ui/src/components');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules') continue;
      walk(full, out);
      continue;
    }
    if (/\.tsx?$/.test(entry)) out.push(full);
  }
  return out;
}

/** Комментарии не в счёт: они по-русски и объясняют, ПОЧЕМУ так сделано. */
function code(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

/**
 * Единственное законное исключение — поисковое значение пункта ⌘K-палитры
 * (`<CommandItem value="action новый проект">`). Его никто не видит: cmdk по
 * нему ОТБИРАЕТ строки, а показывает соседний `<span>`. Это данные поиска, и
 * в словарь им нельзя ровно по тем же соображениям, что и маркерам логов.
 */
function isCommandSearchValue(line: string): boolean {
  return /^(?:<CommandItem\s+)?value=[{`"']/.test(line.trim());
}

describe('подписи компонентов живут в словаре (волна 5)', () => {
  const files = walk(COMPONENTS);

  it('зона скана не пуста — иначе тест зелёный по недосмотру', () => {
    expect(files.length).toBeGreaterThan(30);
  });

  it('ни один компонент не носит подпись прямо в разметке', () => {
    const offenders: string[] = [];
    for (const file of files) {
      code(readFileSync(file, 'utf8'))
        .split('\n')
        .forEach((line, i) => {
          if (!/[А-Яа-яЁё]/.test(line)) return;
          if (isCommandSearchValue(line)) return;
          offenders.push(`${relative(REPO, file)}:${i + 1} — ${line.trim()}`);
        });
    }
    expect(
      offenders,
      'подпись переносится в ui/src/i18n/components.ts и читается через t()/ru.*',
    ).toEqual([]);
  });
});

describe('маркеры разбора логов в словарь не уехали', () => {
  const sourcesFile = resolve(REPO, 'ui/src/lib/deploy-log-sources.ts');
  const sources = readFileSync(sourcesFile, 'utf8');

  /** Подписи шагов сборки — ровно те, по которым идёт разбор `deployment_logs`. */
  const buildLabels = (() => {
    const block = /const BUILD_STEP_LABELS: readonly string\[\] = \[([\s\S]*?)\];/.exec(sources);
    return [...(block?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
  })();

  // `as const` делает значения ЛИТЕРАЛЬНЫМИ типами, поэтому список сводится к
  // обычным `string`: иначе ни предикат, ни `includes` со свободной строкой
  // не проходят по типам.
  const dictionaryStrings: string[] = Object.values(ru).flatMap((v) =>
    typeof v === 'string' ? [v as string] : [],
  );

  it('список маркеров вообще нашёлся — иначе проверка ниже ничего не проверяет', () => {
    expect(buildLabels.length).toBeGreaterThan(0);
    expect(buildLabels).toContain('Installing dependencies');
    expect(buildLabels).toContain('Building release');
  });

  it('ни один маркер не лежит в словаре — там его однажды «переведут»', () => {
    const leaked = buildLabels.filter((label) => dictionaryStrings.includes(label));
    expect(
      leaked,
      'это маркер в уже сохранённых логах, а не подпись: место ему в ui/src/lib/deploy-log-sources.ts',
    ).toEqual([]);
  });

  it('уровни журнала остаются данными: сравнение по уровню, не по подписи', () => {
    // Волна 4 убрала отсюда карту `LEVEL_COLORS`, с одним значением которой
    // сравнивали строку, чтобы выбрать цвет. Возвращать такое — тот же дефект.
    const viewer = readFileSync(resolve(REPO, 'ui/src/components/log-viewer.tsx'), 'utf8');
    expect(viewer).toContain("line.level === 'ERROR'");
    expect(dictionaryStrings).not.toContain('ERROR');
    expect(dictionaryStrings).not.toContain('WARN');
  });
});
