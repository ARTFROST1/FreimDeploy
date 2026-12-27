import { and, desc, eq, gte, lt } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { portalLoginAttempts } from '../db/schema.js';

/**
 * Persistent per-ACCOUNT login lockout.
 *
 * The audit finding was that brute-force protection was per-IP, in-memory and
 * therefore defeated three ways at once: rotate IPs (or just walk an IPv6 /64),
 * distribute the attempts, or wait for a `systemctl restart` to zero the
 * counter. Everything here goes through `portal_login_attempts`, so a restart
 * changes nothing, and the key is the normalized email — the credential being
 * attacked — rather than the network path it arrives on.
 *
 * The per-IP limiter (middleware/rate-limit.ts) stays as the first, cheap
 * layer; this is the one an attacker cannot shed.
 */

/** Consecutive failures that trip the first lockout. */
export const FAILURE_THRESHOLD = 5;
/** Escalation: the 5th consecutive failure buys 15 min, the 6th an hour, the 7th+ a day. */
export const BACKOFF_MS = [15 * 60_000, 60 * 60_000, 24 * 60 * 60_000] as const;
/**
 * How far back failures are counted. A failure older than this stops
 * contributing, so a client who mistyped their password twice last week starts
 * from a clean slate. Matches the longest backoff — anything shorter would let
 * a lockout "expire out of its own window" and silently reopen the account.
 */
export const DECAY_MS = 24 * 60 * 60_000;
/**
 * Rows read per check. Well above `FAILURE_THRESHOLD + BACKOFF_MS.length`, so
 * the level calculation is never truncated, while keeping the query bounded
 * against an account that has been hammered for hours.
 */
const SCAN_LIMIT = 50;

/**
 * Emails are matched case-insensitively and trimmed everywhere the lockout is
 * consulted — otherwise `Client@Example.com ` is a different bucket from
 * `client@example.com` and the whole lockout is bypassed by varying the
 * capitalisation.
 *
 * NOTE: `portal_clients.email` is stored as provisioned and looked up
 * literally, so a lockout can be recorded for an email that no client row
 * matches. That is intentional: refusing to record attempts for unknown
 * emails would be a user-enumeration oracle.
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface LockoutState {
  locked: boolean;
  /** Seconds until the next attempt is allowed. 0 when not locked. */
  retryAfterSec: number;
  /** Consecutive recent failures — for the structured log line, not the client. */
  failures: number;
}

const OPEN: LockoutState = { locked: false, retryAfterSec: 0, failures: 0 };

/**
 * Current lockout state for an email.
 *
 * Counts failures backwards from the newest attempt and stops at the first
 * SUCCESS (a correct password resets the streak) or at the decay horizon. With
 * `n` consecutive failures the account is locked until
 * `newestFailure + BACKOFF_MS[min(n - FAILURE_THRESHOLD, last)]`.
 *
 * DEVIATION FROM «5 неудач за 15 минут»: the count is not restricted to a
 * 15-minute sliding window. A window that short is trivially defeated by
 * pacing attempts just outside it, and — worse — it would expire a 1h/24h
 * lockout from under itself. The 15 minutes survive as the FIRST backoff step;
 * the counting window is the decay horizon above.
 */
export function getLockoutState(
  db: DbClient,
  email: string,
  now: number = Date.now(),
): LockoutState {
  const normalized = normalizeEmail(email);
  const since = new Date(now - DECAY_MS).toISOString();

  const recent = db
    .select({ ts: portalLoginAttempts.ts, ok: portalLoginAttempts.ok })
    .from(portalLoginAttempts)
    .where(and(eq(portalLoginAttempts.email, normalized), gte(portalLoginAttempts.ts, since)))
    .orderBy(desc(portalLoginAttempts.ts), desc(portalLoginAttempts.id))
    .limit(SCAN_LIMIT)
    .all();

  let failures = 0;
  let newestFailureMs: number | null = null;
  for (const row of recent) {
    if (row.ok) break;
    const ms = Date.parse(row.ts);
    if (!Number.isFinite(ms)) continue;
    if (newestFailureMs === null) newestFailureMs = ms;
    failures++;
  }

  if (failures < FAILURE_THRESHOLD || newestFailureMs === null) {
    return { ...OPEN, failures };
  }

  const level = Math.min(failures - FAILURE_THRESHOLD, BACKOFF_MS.length - 1);
  const lockedUntil = newestFailureMs + BACKOFF_MS[level]!;
  if (now >= lockedUntil) return { locked: false, retryAfterSec: 0, failures };

  return {
    locked: true,
    retryAfterSec: Math.max(1, Math.ceil((lockedUntil - now) / 1000)),
    failures,
  };
}

/** Appends one attempt. `ok: true` is what resets the streak in `getLockoutState`. */
export function recordAttempt(
  db: DbClient,
  attempt: { email: string; ip: string; ok: boolean; now?: number },
): void {
  db.insert(portalLoginAttempts)
    .values({
      email: normalizeEmail(attempt.email),
      ip: attempt.ip.slice(0, 64),
      ts: new Date(attempt.now ?? Date.now()).toISOString(),
      ok: attempt.ok,
    })
    .run();
}

/**
 * Atomically claim one credential-verification slot.
 *
 * A separate `getLockoutState()` followed by async scrypt allowed an arbitrary
 * number of concurrent requests to observe the same pre-threshold count. The
 * transaction serializes the check with a pessimistic failure row. A successful
 * login appends `ok:true` later and resets the streak; a failed one simply keeps
 * the reserved row, so there is no second write to race.
 */
export function reserveLoginAttempt(
  db: DbClient,
  attempt: { email: string; ip: string; now?: number },
): LockoutState {
  const now = attempt.now ?? Date.now();
  return db.transaction((tx) => {
    const client = tx as unknown as DbClient;
    const before = getLockoutState(client, attempt.email, now);
    if (before.locked) return before;
    recordAttempt(client, { ...attempt, now, ok: false });
    return OPEN;
  });
}

/**
 * One structured line per FAILED attempt, to the process journal (there is no
 * log pipeline here — journald is the sink). `console.warn` rather than
 * `console.log` so it lands at warning priority and shows up in a
 * `journalctl -p warning` sweep. The email is included deliberately: this log
 * is the operator's only view of who is being attacked, and it never leaves the
 * host.
 */
export function logFailedAttempt(details: {
  email: string;
  ip: string;
  reason: string;
  failures: number;
  lockedForSec?: number;
}): void {
  console.warn(
    JSON.stringify({
      event: 'portal.login.failed',
      email: normalizeEmail(details.email),
      ip: details.ip,
      reason: details.reason,
      failures: details.failures,
      lockedForSec: details.lockedForSec ?? 0,
      at: new Date().toISOString(),
    }),
  );
}

/**
 * Housekeeping: drop attempts past the decay horizon. Called on boot (see
 * src/index.ts) so the table can't grow without bound on a long-lived host.
 * Returns the number of rows deleted.
 */
export function pruneLoginAttempts(db: DbClient, now: number = Date.now()): number {
  const cutoff = new Date(now - DECAY_MS).toISOString();
  return db
    .delete(portalLoginAttempts)
    .where(lt(portalLoginAttempts.ts, cutoff))
    .returning({ id: portalLoginAttempts.id })
    .all().length;
}
