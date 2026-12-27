import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { checkServerHealth } from './server-health.js';

/**
 * Периодический пинг парка (ROADMAP §3.49).
 *
 * `servers.status` писал РОВНО ОДИН путь — ручное «Проверить»
 * (`POST /api/servers/:id/check`). Из-за этого тайл «Серверы» на Обзоре
 * вынужден показывать возраст снимка («проверено 9 дн назад») вместо
 * состояния, а упавший клиентский сервер проявляется упавшими деплоями задним
 * числом: панель узнаёт о нём в тот момент, когда на нём что-то понадобилось.
 *
 * Устройство — как у всех соседей (`backup-scheduler.ts`, `traffic-scheduler.ts`,
 * их доки несут полное обоснование): стартовый прогон через короткую задержку
 * ПЛЮС интервал, оба `unref`'нуты (таймер сам по себе процесс не держит),
 * идемпотентно (повторный вызов при уже заведённых таймерах — no-op), со
 * stop-хуком для тестов. Голый `setInterval` без стартового тика на хосте,
 * который перезапускается чаще периода, не сработал бы ни разу — каждый релиз
 * рестартует панель.
 *
 * ─── Почему 10 минут и почему последовательно ───────────────────────────────
 *
 * Цена одного тика — одно SSH-подключение на сервер. Парк владельца — единицы
 * серверов, так что 10 минут это порядка сотни подключений в сутки на хост:
 * незаметно рядом с деплоями, но достаточно часто, чтобы «упал ночью» не
 * превратилось в «узнали утром по упавшему деплою». Три решения держат это в
 * рамках:
 *
 *   1. **Последовательно, а не `Promise.all`.** Иначе тик открывает N
 *      SSH-сессий разом — на панели это N процессов `ssh`, а на клиентском
 *      сервере всплеск, неотличимый от перебора. Пинг не срочный: очередь по
 *      одному стоит секунды.
 *   2. **Тик не наслаивается на тик.** Недоступный сервер съедает весь свой
 *      таймаут, и на большом парке предыдущий проход может не успеть
 *      закончиться. Флаг `running` пропускает такой запуск целиком.
 *   3. **Журнал шумит только на СМЕНЕ статуса.** Строка «srv-1 online» каждые
 *      10 минут — это 144 строки в сутки на сервер, в которых тонет всё
 *      остальное. Интересен переход, а не факт.
 *
 * Публичный IP фоновый тик не спрашивает (`probeIp: false`,
 * см. `server-health.ts`): это обращение к чужому сервису, и делать его на
 * каждом тике незачем.
 */

const TICK_INTERVAL_MS = 10 * 60 * 1000;
/**
 * Позже стартового тика трафика (270 с) — чтобы свежезагруженный хост не
 * выполнял все стартовые джобы в одну секунду. И достаточно поздно, чтобы
 * панель успела подняться и отдать первый экран: пинг парка не то, ради чего
 * стоит занимать первые минуты после релиза.
 */
const INITIAL_TICK_DELAY_MS = 300_000;
/** Пинг короче ручной проверки: он ничего не собирает про инструменты впервые. */
const PROBE_TIMEOUT_MS = 15_000;

/**
 * Свежую проверку тик пропускает: владелец мог нажать «Проверить» минуту назад,
 * и второе подключение к тому же хосту ничего не добавит. Половина шага —
 * чтобы окно не съедало сам период.
 */
export const RECENT_CHECK_WINDOW_MS = TICK_INTERVAL_MS / 2;

let timer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;
let running = false;

/**
 * Один проход по парку. Последовательно, никогда не бросает — крутится с
 * голого таймера, а необработанное исключение оттуда роняет всю панель.
 */
export async function runServerHealthTick(db: DbClient, now: number = Date.now()): Promise<void> {
  if (running) {
    console.warn('[server-health] предыдущий проход ещё идёт — тик пропущен');
    return;
  }
  running = true;
  try {
    const rows = db.select().from(servers).all();
    for (const server of rows) {
      // Отключённый сервер владелец выключил сознательно — стучаться в него
      // значит спорить с его решением и держать его в журнале.
      if (server.status === 'disabled') continue;
      if (server.lastSeenAt && now - Date.parse(server.lastSeenAt) < RECENT_CHECK_WINDOW_MS) {
        continue;
      }

      try {
        const result = await checkServerHealth(db, server, {
          probeIp: false,
          timeoutMs: PROBE_TIMEOUT_MS,
        });
        if (result.status !== result.previousStatus) {
          console.log(
            `[server-health] ${server.name}: ${result.previousStatus} → ${result.status}` +
              (result.error ? ` (${result.error})` : ''),
          );
        }
      } catch (err) {
        // checkServerHealth не бросает, но один сломанный сервер не имеет права
        // остановить обход остальных ни при каких обстоятельствах.
        console.error(`[server-health] ${server.name}: проверка сорвалась:`, err);
      }
    }
  } catch (err) {
    console.error('[server-health] проход не удался:', err);
  } finally {
    running = false;
  }
}

/** Периодическая проверка живости серверов. No-op для пустого парка. */
export function scheduleServerHealth(db: DbClient): void {
  if (timer || initialTimer) return;

  const run = (label: string) => {
    runServerHealthTick(db).catch((err: unknown) => {
      console.error(`[server-health] ${label} FAILED:`, err);
    });
  };

  initialTimer = setTimeout(() => run('Startup tick'), INITIAL_TICK_DELAY_MS);
  initialTimer.unref();

  timer = setInterval(() => run('Tick'), TICK_INTERVAL_MS);
  timer.unref();
}

/** Test hook: снимает таймеры и флаг прохода, чтобы кейсы не текли друг в друга. */
export function stopServerHealthScheduler(): void {
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  timer = null;
  initialTimer = null;
  running = false;
}
