import { DEPLOY_STEPS } from '@fd/shared';
import type { StepStatus } from '@fd/shared';

/**
 * Полоса шагов деплой-консоли — чистая половина `deploy-console.tsx`.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫЙ МОДУЛЬ. Полоса собиралась не из пришедших событий, а из
 * ФИКСИРОВАННОГО списка `DEPLOY_STEPS`: все узлы отрисованы всегда, события
 * лишь перекрашивают их. Пока каждый шаг из списка выполнялся у каждого
 * проекта, это было незаметно. Шаг `migrate` (spec
 * docs/superpowers/specs/2026-09-02-db-migrations-design.md §3.6) первый, кто
 * эмитится ТОЛЬКО у проектов, объявивших `run.migrate` в `frostdeploy.json`;
 * оставь его в фиксированном списке — и у всех остальных в полосе навсегда
 * повиснет серый «Migrate», то есть панель будет показывать деплой
 * недоделанным. Правило поэтому такое: УСЛОВНЫЙ шаг появляется в полосе тогда
 * и только тогда, когда он о себе заявил.
 *
 * Логика вынесена в `lib/`, потому что `ui/vitest.config.ts` не поднимает
 * jsdom и берёт только `*.test.ts` (инвариант 5 карты docs/map/ui.md):
 * в `.tsx` она была бы непокрываемой.
 */

/** Форма SSE-события деплоя, достаточная для сборки полосы (см. `hooks/use-sse.ts`). */
export interface DeployEventLike {
  type: string;
  /** Есть только у посервисных событий мультисервисного деплоя (D-P3-4). */
  service?: string;
  [key: string]: unknown;
}

export interface StripStep {
  /**
   * Свободная строка, а не `DeployStep`: полоса живёт по своим правилам
   * видимости, и завязывать её на union общего пакета незачем.
   */
  step: string;
  status: StepStatus;
  message?: string;
}

/** Статусы, после которых деплой уже ничего о себе не сообщит. */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['success', 'failed', 'cancelled']);

/**
 * Шаги, которые выполняются НЕ у каждого деплоя. В полосе они появляются
 * только тогда, когда конкретный деплой их назвал.
 *
 * - `migrate` — только у проектов с `run.migrate` (§3.6 спеки).
 * - `sync` — наследство: в `DEPLOY_STEPS` он есть, но НИ ОДНА ветка пайплайна
 *   его не эмитит (grep по `server/src` — ни одного `step('sync'`). Зелёным он
 *   до сих пор загорался по чистой случайности маркерного счёта (см.
 *   `MARKER_SLOTS`): позицию `sync` занимал безымянный маркер шага `env`.
 *   Как только полоса научилась читать ИМЕНА, случайность исчезла — и держать
 *   узел, который никогда не выполняется, значило бы завести второй
 *   вечно-серый «Migrate». Витрина (`ui/src/demo/install.ts`) шаг `sync`
 *   эмитит по-настоящему, поэтому у неё он и остаётся виден.
 */
const CONDITIONAL_STEP_NAMES: ReadonlySet<string> = new Set(['sync', 'migrate']);

/** Шаги, которые видит КАЖДЫЙ деплой. */
export const ALWAYS_STEPS: readonly string[] = DEPLOY_STEPS.filter(
  (s) => !CONDITIONAL_STEP_NAMES.has(s),
);

/**
 * Позиционная шкала МАРКЕРНОГО фолбэка — список, по которому счёт анонимных
 * `==>` раскладывался всегда: `DEPLOY_STEPS` без `migrate`. Ровно на нём
 * сошёлся исторический счёт (маркер `env` встаёт в позицию `sync`, а сам
 * `sync` пайплайн не эмитит), и трогать его нельзя: по нему до сих пор
 * читаются старые записи в БД, которые никто не переписывает. Замок —
 * тест «MARKER_SLOTS — это те самые семь шагов».
 */
export const MARKER_SLOTS: readonly string[] = DEPLOY_STEPS.filter((s) => s !== 'migrate');

/** Порядок узлов в полосе задаёт общий контракт `DEPLOY_STEPS`. */
const ORDER: readonly string[] = DEPLOY_STEPS;

function isStripStep(name: string): boolean {
  return ORDER.includes(name);
}

/** `==> <label>` — строка, которую пайплайн пишет на СТАРТЕ каждого шага. */
const STEP_MARKER_RE = /(^|\])\s*==>/;

/**
 * `Timings: fetch 1.2s, … (total 62.0s)` и, если деплой встал, хвост
 * `, failed on <шаг>`. ЕДИНСТВЕННОЕ место в `deployment_logs`, где шаги
 * названы по именам: маркеры `==>` анонимны, а события «шаг завершён» живут
 * только в SSE и до БД не доезжают (`logTimingSummary`,
 * server/src/pipeline/deploy-pipeline.ts — пишется и на успехе, и на отказе,
 * и длительность упавшего шага туда тоже попадает).
 */
const TIMINGS_RE = /(^|\])\s*Timings:\s*(.*)$/;
const FAILED_ON_RE = /,\s*failed on\s+([A-Za-z0-9_-]+)\s*$/;

interface Timings {
  /** Имена шагов, которые ВЫПОЛНЯЛИСЬ, в порядке выполнения. */
  names: string[];
  /** Шаг, на котором деплой встал, — или `null`, если он дошёл до конца. */
  failedOn: string | null;
}

interface LogScan {
  timings: Timings | null;
  markerCount: number;
}

function parseTimings(tail: string): Timings {
  const failed = FAILED_ON_RE.exec(tail);
  const failedOn = failed?.[1] ?? null;
  const withoutFailure = failed ? tail.slice(0, failed.index) : tail;
  // `(total 62.0s)` — не шаг; всё после него уже разобрано выше.
  const list = withoutFailure.split('(total')[0] ?? '';
  const names: string[] = [];
  for (const chunk of list.split(',')) {
    // `fetch 1.2s` → `fetch`. Пустые куски и мусор отбрасываются.
    const name = chunk.trim().split(/\s+/)[0] ?? '';
    if (name) names.push(name);
  }
  return { names, failedOn };
}

function scanLog(lines: readonly string[]): LogScan {
  let markerCount = 0;
  let timings: Timings | null = null;
  for (const line of lines) {
    if (STEP_MARKER_RE.test(line)) {
      markerCount++;
      continue;
    }
    const match = TIMINGS_RE.exec(line);
    // Побеждает ПОСЛЕДНЯЯ строка: своя у каждого деплоя, а лог читается целиком.
    if (match) timings = parseTimings(match[2] ?? '');
  }
  return { timings, markerCount };
}

/**
 * Полоса по ИМЕНАМ — путь для всех деплоев, чей лог содержит строку
 * `Timings:`. Гадать по количеству маркеров больше не нужно: строка называет
 * каждый выполнявшийся шаг и отдельно тот, на котором деплой встал.
 *
 * Именно это чинит главный случай: деплой, упавший НА МИГРАЦИИ, показывает
 * красный `Migrate`, а не красный `restart`. Разница не косметическая —
 * владелец по этой полосе решает, не осталась ли схема впереди кода (§3.7).
 *
 * `failed on` авторитетнее статуса деплоя: строка пишется в тот же момент, что
 * и перевод деплоя в `failed`, и если статус ещё не догнал (живой поток), шаг
 * всё равно упал. Правило «пока идёт — не красим в упавший» остаётся там, где
 * оно и родилось, — в маркерном фолбэке, где «последний начавшийся» это
 * догадка, а не факт.
 */
function stripFromNames(timings: Timings): Map<string, StripStep> {
  const out = new Map<string, StripStep>();
  for (const s of ALWAYS_STEPS) out.set(s, { step: s, status: 'pending' });
  for (const name of timings.names) {
    // `env`, `activate`, `reconcile`, `proxy`, `cleanup` в полосе не
    // представлены — молча пропускаем, как и раньше.
    if (!isStripStep(name)) continue;
    out.set(name, { step: name, status: name === timings.failedOn ? 'failed' : 'success' });
  }
  // Упал шаг, которого в полосе нет (`env`, `proxy`, `cleanup`): красного узла
  // не будет вовсе. Это честнее, чем обвинить соседний, — про сам отказ
  // говорят баннер деплоя и лог.
  return out;
}

/**
 * Полоса по МАРКЕРАМ — фолбэк для логов без строки `Timings:`: старые записи в
 * БД (их никто не переписывает) и живой деплой, который до неё ещё не дошёл.
 * Пайплайн пишет `==> <label>` на старте каждого шага, поэтому считаем,
 * сколько шагов началось, и показываем, где деплой встал, вместо того чтобы
 * красить всю полосу в зелёный или красный (AUDIT T3.2).
 *
 * `keepUnreportedSlots` — для ИСТОРИИ. У старых записей и у фикстур витрины
 * маркер `==> Sync` реален, а имён нет: спрятать позицию значило бы задним
 * числом переписать вид уже сохранённых деплоев. У ЖИВОГО деплоя всё наоборот
 * — там маркеры лишь заполняют пробел до прихода настоящих событий, и
 * показывать по ним шаг, которого пайплайн не выполняет, незачем: он всё
 * равно исчезнет, когда придёт `Timings:`.
 */
function stripFromMarkers(
  markerCount: number,
  status: string | null,
  keepUnreportedSlots: boolean,
): Map<string, StripStep> {
  const out = new Map<string, StripStep>();
  for (const s of ALWAYS_STEPS) out.set(s, { step: s, status: 'pending' });
  const finished = status !== null && TERMINAL_STATUSES.has(status);
  MARKER_SLOTS.forEach((step, i) => {
    if (!out.has(step) && !keepUnreportedSlots) return;
    let stepStatus: StepStatus;
    if (status === 'success') {
      // Всё, что выполнялось, — выполнилось успешно; шаги, которые статика
      // пропускает, остаются pending.
      stepStatus = i < markerCount ? 'success' : 'pending';
    } else if (i < markerCount - 1) {
      stepStatus = 'success'; // начался более поздний шаг — значит этот закончился
    } else if (i === markerCount - 1) {
      // Последний начавшийся шаг — то место, где сломалось, но только если
      // деплой уже окончен. Пока он идёт, это просто текущий шаг: называть
      // его упавшим — значит рисовать красным каждый деплой, открытый со
      // страницы истории, и зеленить его после перезагрузки.
      stepStatus = finished ? 'failed' : 'running';
    } else {
      stepStatus = 'pending'; // не дошло
    }
    out.set(step, { step, status: stepStatus });
  });
  return out;
}

function sorted(steps: ReadonlyMap<string, StripStep>): StripStep[] {
  return Array.from(steps.values()).sort((a, b) => ORDER.indexOf(a.step) - ORDER.indexOf(b.step));
}

/**
 * Полоса шагов ЖИВОГО деплоя.
 *
 * Консоль, подключившаяся к деплою на середине — переоткрытая вкладка или
 * переподключение после рестарта панели, — получает повтор ЛОГА, а не уже
 * отгремевших step-событий, поэтому каждый законченный шаг выглядел серым.
 * Начальное приближение берётся из лога; настоящие события ниже перекрывают
 * догадку, как только приходят.
 *
 * В полосу попадают ТОЛЬКО project-level (без `service`) события. Посервисные
 * переиспользуют те же имена шагов и несут running/success лишь за свой
 * сервис — никогда исправляющий `failed` за соседа, который упадёт позже.
 * Сворачивать их сюда значило затирать общую полосу устаревшим состоянием
 * (узел зеленел от успеха одного сервиса, пока у другого тот же шаг ещё шёл
 * или уже упал) и давать мигание success/running на мультисервисе. Их
 * отдельно ведёт `buildServiceStepGroups` в `deploy-console.tsx`.
 */
export function buildDeployStepStrip(events: readonly DeployEventLike[]): StripStep[] {
  const scan = scanLog(events.filter((e) => e.type === 'log').map((e) => String(e.message ?? '')));
  const steps = scan.timings
    ? stripFromNames(scan.timings)
    : stripFromMarkers(scan.markerCount, null, false);

  for (const e of events) {
    if (e.type !== 'step' || e.service) continue;
    const name = String(e.step ?? '');
    if (!isStripStep(name)) continue;
    steps.set(name, {
      step: name,
      status: e.status as StepStatus,
      message: (e.message as string) ?? undefined,
    });
  }
  return sorted(steps);
}

/**
 * Полоса шагов СОХРАНЁННОГО деплоя, восстановленная из его логов: по именам,
 * если лог содержит строку `Timings:`, иначе — по счёту маркеров.
 */
export function historicalDeployStepStrip(status: string, rawLogs: string | null): StripStep[] {
  const scan = scanLog((rawLogs ?? '').split('\n'));
  const steps = scan.timings
    ? stripFromNames(scan.timings)
    : stripFromMarkers(scan.markerCount, status, true);
  return sorted(steps);
}
