import { and, desc, eq, gte, lt, ne } from 'drizzle-orm';
import { loginAttempts, type DbClient } from '@fd/db';

/**
 * Brute-force lockout and the login audit trail.
 *
 * The design choice that matters: the counter is keyed on the ACCOUNT, not the
 * source IP, and it lives in SQLite.
 *
 * An IP-keyed in-memory limiter (what the panel had) is defeated by three cheap
 * moves, all confirmed against the old code: rotate through a routed IPv6 /64
 * for effectively unlimited distinct keys; spread 5-per-minute across a few
 * hundred residential proxies; or wait for any process restart, which wipes the
 * Map. Keying on the credential closes all three at once — every guess against
 * `admin` counts, whoever sends it.
 *
 * The per-IP limiter stays in place as a complementary control (it protects
 * against one host hammering many endpoints); this is the one that protects the
 * password itself.
 */

export const LOCKOUT_THRESHOLD = 10;
/** Only failures inside this window count toward the threshold. */
export const LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const BASE_LOCKOUT_MS = 60 * 1000;
export const MAX_LOCKOUT_MS = 15 * 60 * 1000;
/** Attempts older than this are pruned — the table is a rolling audit log. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type AttemptStage = 'password' | 'totp' | 'recovery' | 'captcha' | 'locked';

export interface AttemptContext {
  account?: string;
  ip?: string | null;
  userAgent?: string | null;
  stage?: AttemptStage;
}

export interface LockStatus {
  locked: boolean;
  /** Seconds until another attempt is accepted (0 when not locked). */
  retryAfterSec: number;
  /** Consecutive failures since the last success, within the window. */
  recentFailures: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * SQLite stores `created_at` via `datetime('now')`, i.e. `YYYY-MM-DD HH:MM:SS`
 * in UTC. Comparisons must use the same textual shape, hence `iso()` above
 * rather than a raw ISO string with `T`/`Z`.
 */
export function recordAttempt(db: DbClient, ok: boolean, ctx: AttemptContext = {}): void {
  const account = ctx.account ?? 'admin';
  db.insert(loginAttempts)
    .values({
      account,
      ip: ctx.ip ?? null,
      userAgent: ctx.userAgent ?? null,
      ok,
      stage: ctx.stage ?? 'password',
    })
    .run();

  // Structured line so `journalctl -p warning -u frostdeploy` is a usable
  // incident trail. Never include the submitted password or the session token.
  if (!ok) {
    console.warn(
      `[auth] FAILED login account=${account} stage=${ctx.stage ?? 'password'} ip=${ctx.ip ?? 'unknown'}`,
    );
  } else {
    console.log(`[auth] login OK account=${account} ip=${ctx.ip ?? 'unknown'}`);
  }

  pruneOldAttempts(db);
}

/**
 * Consecutive failures since the last successful login, within the window.
 *
 * Записи `stage: 'locked'` в счёт НЕ идут (SEC-F10). Это не догадка о попытке
 * подобрать пароль, а отказ, который выдала сама блокировка ДО всякой проверки
 * — учётные данные там даже не читались. Считать их значит позволить каждому
 * стуку в закрытую дверь удлинять блокировку.
 *
 * Замер на живом стенде 2026-09-07: до правки оставалось 172 с; ОДИН запрос
 * через 30 секунд — и осталось 449. Часы перезапускались, длительность
 * удваивалась. То есть один запрос в минуту держал чужой аккаунт запертым
 * бесконечно, зная только имя пользователя, — ровно тот отказ в обслуживании,
 * который комментарий к `lockoutDurationMs` обещает не допустить, ограничивая
 * длительность. Ограничения длительности мало: окно отсчитывалось от ПОСЛЕДНЕЙ
 * неудачи, и оно же переставлялось каждым отказом.
 *
 * Для журнала такие записи по-прежнему пишутся: «кто-то стучался, пока было
 * закрыто» — ценный след, просто не улика подбора.
 */
export function countRecentFailures(
  db: DbClient,
  account = 'admin',
  now: number = Date.now(),
): number {
  const since = iso(now - LOCKOUT_WINDOW_MS);
  const rows = db
    .select({
      ok: loginAttempts.ok,
      stage: loginAttempts.stage,
      createdAt: loginAttempts.createdAt,
    })
    .from(loginAttempts)
    .where(and(eq(loginAttempts.account, account), gte(loginAttempts.createdAt, since)))
    .orderBy(desc(loginAttempts.createdAt))
    .all();

  let failures = 0;
  for (const row of rows) {
    // A success resets the streak — that is what makes a legitimate login clear
    // the lockout instead of leaving the operator throttled for 15 minutes.
    if (row.ok) break;
    if (row.stage === 'locked') continue;
    failures++;
  }
  return failures;
}

/**
 * Exponential backoff: 10 failures → 1 min, doubling per extra failure, capped
 * at 15 min. Capped deliberately — an uncapped lockout on a single-account
 * panel is a denial-of-service an anonymous attacker could hold open forever.
 */
export function lockoutDurationMs(failures: number): number {
  if (failures < LOCKOUT_THRESHOLD) return 0;
  const overshoot = failures - LOCKOUT_THRESHOLD;
  return Math.min(BASE_LOCKOUT_MS * 2 ** overshoot, MAX_LOCKOUT_MS);
}

export function getLockStatus(
  db: DbClient,
  account = 'admin',
  now: number = Date.now(),
): LockStatus {
  const failures = countRecentFailures(db, account, now);
  const duration = lockoutDurationMs(failures);
  if (duration === 0) {
    return { locked: false, retryAfterSec: 0, recentFailures: failures };
  }

  // Якорь окна — последняя НАСТОЯЩАЯ неудача, а не последний стук в закрытую
  // дверь (SEC-F10). Иначе `unlockAt` уезжает вперёд от каждого отказа, и
  // владелец, который просто повторяет попытку рано, сам отодвигает себе разбан.
  const last = db
    .select({ createdAt: loginAttempts.createdAt })
    .from(loginAttempts)
    .where(
      and(
        eq(loginAttempts.account, account),
        eq(loginAttempts.ok, false),
        ne(loginAttempts.stage, 'locked'),
      ),
    )
    .orderBy(desc(loginAttempts.createdAt))
    .limit(1)
    .get();

  if (!last) return { locked: false, retryAfterSec: 0, recentFailures: failures };

  // Stored as UTC 'YYYY-MM-DD HH:MM:SS'; make the Z explicit so the host's
  // local timezone cannot shift the unlock time by hours.
  const lastMs = Date.parse(`${last.createdAt.replace(' ', 'T')}Z`);
  const unlockAt = lastMs + duration;
  if (unlockAt <= now) {
    return { locked: false, retryAfterSec: 0, recentFailures: failures };
  }
  return {
    locked: true,
    retryAfterSec: Math.ceil((unlockAt - now) / 1000),
    recentFailures: failures,
  };
}

/** Recent attempts for the panel's security page. */
export function listRecentAttempts(
  db: DbClient,
  limit = 50,
): Array<{
  id: string;
  account: string;
  ip: string | null;
  userAgent: string | null;
  ok: boolean;
  stage: string;
  createdAt: string;
}> {
  return db
    .select()
    .from(loginAttempts)
    .orderBy(desc(loginAttempts.createdAt))
    .limit(Math.min(Math.max(limit, 1), 500))
    .all();
}

/** Count of failures since the last success — surfaced on the dashboard. */
export function failuresSinceLastSuccess(db: DbClient, account = 'admin'): number {
  const rows = db
    .select({ ok: loginAttempts.ok })
    .from(loginAttempts)
    .where(eq(loginAttempts.account, account))
    .orderBy(desc(loginAttempts.createdAt))
    .limit(500)
    .all();
  let n = 0;
  for (const r of rows) {
    if (r.ok) break;
    n++;
  }
  return n;
}

export function pruneOldAttempts(db: DbClient, now: number = Date.now()): void {
  db.delete(loginAttempts)
    .where(lt(loginAttempts.createdAt, iso(now - RETENTION_MS)))
    .run();
}
