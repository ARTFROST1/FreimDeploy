import type { DbClient } from '@fd/db';
import { SELF_UPDATE_AUTO_WINDOW, compareReleaseVersions } from '@fd/shared';
import { appVersion } from '../lib/app-version.js';
import type { SelfUpdateDeps } from './self-update-service.js';
import {
  SelfUpdateRefusal,
  checkLatestRelease,
  isAutoUpdateEnabled,
  isQueueBusy,
  readLastRun,
  readLatest,
  resolvePendingRun,
  startSelfUpdate,
} from './self-update-service.js';

/**
 * Планировщик самообновления панели (спека
 * docs/superpowers/specs/2026-09-07-self-update-design.md, §4.4).
 *
 * ─── Почему тик 15 минут, а не суточный интервал ────────────────────────────
 *
 * `checkLatestRelease` зовётся раз в сутки — это и есть частота, с которой
 * нужен сам ответ. Но голый `setInterval(24h)` на хосте, который перезапускает
 * панель чаще, чем раз в сутки (см. `server-health-scheduler.ts` — та же
 * ловушка), рискует не выстрелить НИ РАЗУ: если рестарт всегда приходится
 * раньше суточной отметки, интервал вечно обнуляется. Поэтому тик короткий
 * (15 минут, как окно автообновления шириной в час — заведомо попадает внутрь
 * него минимум трижды) и сам решает на каждом проходе, назрела ли суточная
 * проверка (`CHECK_INTERVAL_MS`) и не пора ли стартовать обновление. Роль
 * `INITIAL_TICK_DELAY_MS` та же, что у стартовых тиков соседей: свежепод-
 * нятая панель не обязана мгновенно решать про обновление самой себя.
 *
 * ─── Почему окно 04:00–05:00 после бэкапов ──────────────────────────────────
 *
 * `SELF_UPDATE_AUTO_WINDOW` (см. `@fd/shared`) стоит НАМЕРЕННО позже
 * `fd-backup@.timer` (02:30 + разброс до 30 минут): обновление рестартует
 * панель, а с ней и воркер задач — начать его в момент, когда ночной бэкап ещё
 * может идти, значит рискнуть оборвать снимок. Час свободен к 04:00 почти
 * всегда.
 *
 * ─── Почему провал того же релиза не повторяется ────────────────────────────
 *
 * `last.result === 'failed' && last.toVersion === latest.version` — тот же
 * релиз уже пробовали ставить этой ночью (или предыдущей) и он откатился.
 * Повторять попытку на тех же байтах каждые 15 минут до утра — не чинить, а
 * долбить рестартами то, что и так не работает; ждать нового релиза с фиксом
 * дешевле и безопаснее для очереди.
 *
 * ─── Свежая проверка ПЕРЕД стартом ──────────────────────────────────────────
 *
 * Суточной записи `self_update_latest` могло быть почти 24 часа — GitHub мог
 * выпустить фикс за это время. Поэтому, дойдя до всех отказных веток живым,
 * тик ещё раз спрашивает `releases/latest`, и лишь после этого решает,
 * стартовать ли `fd-selfupdate.service`. Заказ вызовов (сеть → `exec`) —
 * контракт, замок на него в тесте планировщика.
 *
 * `checkLatestRelease` НИКОГДА не бросает: на сетевой беде она молча держит
 * прошлую `version` и пишет `error` в запись (см. её же доку в
 * `self-update-service.ts`). Именно поэтому её результат мало проверить на
 * «есть версия новее» — свежая проверка существует затем, чтобы не стартовать
 * на несвежих данных, а `error` здесь и значит «свежих данных не вышло
 * получить»: `latest.error` после ЭТОГО вызова останавливает тик
 * (`skipped:check-failed`) раньше сравнения версий, даже если прошлая
 * `version` в записи технически новее текущей.
 *
 * ─── Журнал шумит только на СМЕНЕ причины отказа автоматики ─────────────────
 *
 * Тот же приём, что у пинга парка (`server-health-scheduler.ts`): при пустой
 * очереди в 04:15 тик писал бы одну и ту же строку раз в 15 минут до 05:00 —
 * четыре штуки за ночь, в которых тонет единственная содержательная (когда
 * причина СМЕНИЛАСЬ). Модульный `lastSkipReason` печатает строку один раз на
 * переход.
 */

/** Как часто в принципе имеет смысл спрашивать `releases/latest`. */
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Частота тика — короче суток, чтобы попасть в часовое окно и не пропустить его целиком. */
export const TICK_INTERVAL_MS = 15 * 60 * 1000;
/** Стартовый тик — позже, чем у соседей по цепочке, панели есть чем заняться первой. */
export const INITIAL_TICK_DELAY_MS = 7 * 60 * 1000;

export interface SelfUpdateSchedulerDeps extends SelfUpdateDeps {
  /** Подменяется в тестах: локальный час хоста для окна автообновления. */
  localHour?: (nowMs: number) => number;
}

let timer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;
let running = false;
/** Причина последнего отказа авто-пути — журнал шумит только на её смене. */
let lastSkipReason: string | null = null;

function noteSkip(reason: string): void {
  if (reason !== lastSkipReason) {
    console.log(`[self-update] авто: ${reason}`);
    lastSkipReason = reason;
  }
}

/**
 * Один проход планировщика. Никогда не бросает — крутится с голого таймера,
 * а необработанное исключение оттуда роняет всю панель.
 */
export async function runSelfUpdateTick(
  db: DbClient,
  deps: SelfUpdateSchedulerDeps = {},
  nowMs: number = deps.now?.() ?? Date.now(),
): Promise<'checked' | 'started' | 'idle' | `skipped:${string}`> {
  if (running) return 'skipped:overlap';
  running = true;
  try {
    let latest = readLatest(db);
    let outcome: 'idle' | 'checked' = 'idle';
    if (
      !latest ||
      Number.isNaN(Date.parse(latest.checkedAt)) ||
      nowMs - Date.parse(latest.checkedAt) >= CHECK_INTERVAL_MS
    ) {
      latest = await checkLatestRelease(db, { ...deps, now: () => nowMs });
      outcome = 'checked';
    }

    if (!isAutoUpdateEnabled(db)) {
      noteSkip('auto-disabled');
      return outcome === 'checked' ? outcome : 'skipped:auto-disabled';
    }

    const hour = (deps.localHour ?? ((ms: number) => new Date(ms).getHours()))(nowMs);
    if (hour < SELF_UPDATE_AUTO_WINDOW.startHour || hour >= SELF_UPDATE_AUTO_WINDOW.endHour) {
      noteSkip('outside-window');
      return 'skipped:outside-window';
    }

    const current = (deps.currentVersion ?? appVersion)();
    if (current === 'dev') {
      noteSkip('dev');
      return 'skipped:dev';
    }

    await resolvePendingRun(db, deps);
    const last = readLastRun(db);
    if (last?.result === 'pending') {
      noteSkip('pending');
      return 'skipped:pending';
    }
    if (isQueueBusy(db)) {
      noteSkip('queue-busy');
      return 'skipped:queue-busy';
    }

    // Свежая проверка ПЕРЕД стартом: суточным данным могло быть 23 часа.
    latest = await checkLatestRelease(db, { ...deps, now: () => nowMs });
    // `checkLatestRelease` не бросает на сетевой беде — она держит прошлую
    // версию и пишет `error`. Свежая проверка ради того и звалась, чтобы не
    // стартовать на несвежих данных: беда самой проверки — тоже повод не
    // стартовать, а не повод поверить устаревшей версии из записи.
    if (latest.error) {
      noteSkip('check-failed');
      return 'skipped:check-failed';
    }
    if (!latest.version || compareReleaseVersions(latest.version, current) <= 0) {
      noteSkip('no-update');
      return 'skipped:no-update';
    }
    if (last?.result === 'failed' && last.toVersion === latest.version) {
      noteSkip('failed-before');
      return 'skipped:failed-before';
    }

    await startSelfUpdate(db, { trigger: 'auto' }, deps);
    lastSkipReason = null;
    console.log(`[self-update] автообновление ${current} → ${latest.version} запущено`);
    return 'started';
  } catch (err) {
    // `startSelfUpdate` отказывает по причинам, которые тик сам не
    // предвидел здесь (`unit_missing` — юнит ни разу не ставили на этом
    // хосте, `running` — гонка с ручным стартом): это НЕ сбой, а обычный
    // повод подождать до следующего тика. `unit_missing` в частности —
    // нормальное состояние КАЖДОГО хоста, установленного до появления юнита:
    // с включённым тумблером это иначе была бы `console.error` каждые 15
    // минут в окне, вечно, да ещё и в обход дедупликации `noteSkip`.
    if (err instanceof SelfUpdateRefusal) {
      noteSkip(err.reason);
      return `skipped:${err.reason}`;
    }
    console.error('[self-update] тик не удался:', err);
    return 'skipped:error';
  } finally {
    running = false;
  }
}

/** Суточная проверка релиза и ночное окно автообновления. No-op при повторном вызове. */
export function scheduleSelfUpdate(db: DbClient, deps: SelfUpdateSchedulerDeps = {}): void {
  if (timer || initialTimer) return;

  const run = (label: string) => {
    runSelfUpdateTick(db, deps).catch((err: unknown) => {
      console.error(`[self-update] ${label} FAILED:`, err);
    });
  };

  initialTimer = setTimeout(() => run('Startup tick'), INITIAL_TICK_DELAY_MS);
  initialTimer.unref();

  timer = setInterval(() => run('Tick'), TICK_INTERVAL_MS);
  timer.unref();
}

/** Test hook: снимает таймеры и флаги, чтобы кейсы не текли друг в друга. */
export function stopSelfUpdateScheduler(): void {
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  timer = null;
  initialTimer = null;
  running = false;
  lastSkipReason = null;
}
