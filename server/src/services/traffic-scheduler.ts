import type { DbClient } from '@fd/db';
import { runTrafficScheduleTick } from './traffic-service.js';
import { makePrivateKeyResolver } from './ssh-key-service.js';

/**
 * Daily heartbeat for the traffic-metrics job (task П5, ROADMAP §3.5).
 * Mirrors every sibling scheduler in backup-scheduler.ts (its own module doc
 * has the full rationale): a short startup catch-up run PLUS a 24h interval,
 * both `unref`'d so neither keeps the process alive on its own, idempotent
 * (guarded by the `timer`/`initialTimer` check below), with a stop hook for
 * tests. The same lesson those carry scars from applies here too — a bare
 * `setInterval(24h)` never fires on a host that restarts at least daily
 * (every release restarts the panel), so the first real run would never
 * happen without the startup timer.
 *
 * Never throws off the timer callback: `runTrafficScheduleTick` already
 * isolates every server/project internally and does not throw, but the
 * `.catch` here is belt-and-suspenders against a synchronous failure (e.g. a
 * closed DB handle) escaping before the first `await`.
 */
const DAY_MS = 24 * 60 * 60 * 1000;
/** Staggered after backup-scheduler.ts's own chain (scheduleHealthChecks's 240s is the last of those). */
const INITIAL_SCHEDULE_DELAY_MS = 270_000;

let timer: ReturnType<typeof setInterval> | null = null;
let initialTimer: ReturnType<typeof setTimeout> | null = null;

/** Daily traffic-log aggregation scheduling. Safe no-op for servers/projects with no access-log data yet. */
export function scheduleTraffic(db: DbClient): void {
  if (timer || initialTimer) return;

  const resolvePrivateKey = makePrivateKeyResolver(db);

  const run = (label: string) => {
    runTrafficScheduleTick(db, resolvePrivateKey).catch((err: unknown) => {
      console.error(`[traffic-scheduler] ${label} FAILED:`, err);
    });
  };

  initialTimer = setTimeout(() => run('Startup tick'), INITIAL_SCHEDULE_DELAY_MS);
  initialTimer.unref();

  timer = setInterval(() => run('Daily tick'), DAY_MS);
  timer.unref();
}

/** Test hook: clears the timers so a suite does not leak them between cases. */
export function stopTrafficScheduler(): void {
  if (timer) clearInterval(timer);
  if (initialTimer) clearTimeout(initialTimer);
  timer = null;
  initialTimer = null;
}
