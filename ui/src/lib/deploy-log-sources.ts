import { JOURNAL_TAIL_HEADER_PREFIX, JOURNAL_TAIL_FOOTER_PREFIX } from '@fd/shared';

/**
 * Разбор сохранённого лога деплоя ПО ИСТОЧНИКАМ — чистая половина вкладки
 * «Логи» проекта (`ui/src/pages/project-logs.tsx`, §3.38б).
 *
 * ЗАЧЕМ. `deployment_logs` — это одна лента, в которую сливаются три разные
 * вещи: вывод команды сборки (чужой, самый шумный), вывод приложения
 * (хвост журнала юнита, §3.38а) и собственные строки платформы (что делала
 * панель — юниты, права, домены, тайминги). Владелец, ищущий «почему сайт не
 * собрался», и владелец, ищущий «почему процесс не поднялся», листают одну и
 * ту же простыню. Разложить её можно без единого нового поля в БД, потому что
 * пайплайн уже размечает ленту сам:
 *
 *  - `==> <подпись>` — начало шага, `<== <подпись>: X.Xs` — конец
 *    (`step()` в `server/src/pipeline/deploy-pipeline.ts`);
 *  - блок хвоста журнала обрамлён рамкой из `@fd/shared`
 *    (`journalTailHeader`/`journalTailFooter`).
 *
 * ПРАВИЛО. Строка принадлежит тому шагу, внутри которого она напечатана.
 * Шаги `install`/`build` — «сборка», всё остальное — «платформа», блок журнала
 * — «приложение», где бы он ни стоял. Узнаётся шаг по ПОДПИСИ, а не по имени:
 * в `deployment_logs` маркеры анонимны (имена шагов есть только в строке
 * `Timings:` — см. `ui/src/lib/deploy-steps.ts`), и подписи здесь — тот же
 * контракт, что там позиции маркеров: их менять нельзя, не переучив обе
 * половины панели.
 *
 * Неизвестная подпись — «платформа», а не отдельная корзина: лучше показать
 * строку не в той вкладке, чем спрятать её от читателя совсем.
 */

export type LogSource = 'build' | 'app' | 'platform';

export interface SourcedLine {
  line: string;
  source: LogSource;
}

/** Подписи шагов, чей вывод — это вывод чужих команд, а не панели. */
const BUILD_STEP_LABELS: readonly string[] = [
  'Installing dependencies',
  'Building release',
  // guest-ветка (режим похоронен, но её логи в базе остались)
  'Building on the control plane',
];

/**
 * Необязательный префикс `[<сервис>] ` мультисервисного деплоя — та же форма,
 * что у `SERVICE_PREFIX_RE` в `deploy-console.tsx`: имя сервиса, а не любая
 * скобка (`[vite]`, `[webpack]` тоже бывают, но не в начале маркера).
 */
const SERVICE_PREFIX = String.raw`(?:\[[a-z0-9][a-z0-9-]{0,31}\]\s+)?`;
const STEP_OPEN_RE = new RegExp(`^${SERVICE_PREFIX}==>\\s*(.*)$`);
const STEP_CLOSE_RE = new RegExp(`^${SERVICE_PREFIX}<==\\s`);

function stripServicePrefix(line: string): string {
  return line.replace(new RegExp(`^${SERVICE_PREFIX}`), '');
}

function isBuildLabel(label: string): boolean {
  return BUILD_STEP_LABELS.some((l) => label.startsWith(l));
}

/**
 * Раскладывает лог по источникам, сохраняя порядок строк.
 *
 * Автомат из трёх состояний: текущая секция (сборка/платформа) плюс флаг «мы
 * внутри блока журнала». Рамка блока считается «приложением» вместе с
 * содержимым — иначе заголовок «journalctl -u …» оставался бы во вкладке
 * платформы, объясняя блок, которого там нет.
 */
export function classifyDeployLog(raw: string | null | undefined): SourcedLine[] {
  const out: SourcedLine[] = [];
  let section: LogSource = 'platform';
  let inJournal = false;

  for (const line of (raw ?? '').split('\n')) {
    if (line.length === 0) continue;
    const bare = stripServicePrefix(line);

    if (inJournal) {
      out.push({ line, source: 'app' });
      if (bare.startsWith(JOURNAL_TAIL_FOOTER_PREFIX)) inJournal = false;
      continue;
    }
    if (bare.startsWith(JOURNAL_TAIL_HEADER_PREFIX)) {
      inJournal = true;
      out.push({ line, source: 'app' });
      continue;
    }

    const open = STEP_OPEN_RE.exec(line);
    if (open) {
      section = isBuildLabel(open[1] ?? '') ? 'build' : 'platform';
      out.push({ line, source: section });
      continue;
    }
    if (STEP_CLOSE_RE.test(line)) {
      // Закрывающая строка принадлежит своему шагу, а следующая за ней — уже
      // ничьей секции: до следующего `==>` пайплайн пишет от себя.
      out.push({ line, source: section });
      section = 'platform';
      continue;
    }

    out.push({ line, source: section });
  }
  return out;
}

/** Строки одного источника — то, что рисует вкладка. */
export function deployLogLinesFor(raw: string | null | undefined, source: LogSource): string[] {
  return classifyDeployLog(raw)
    .filter((l) => l.source === source)
    .map((l) => l.line);
}
