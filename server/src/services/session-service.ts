import { randomBytes } from 'node:crypto';
import { eq, lt } from 'drizzle-orm';
import { sessions } from '@fd/db';
import type { DbClient } from '@fd/db';
import { hashToken } from '../lib/crypto.js';

/**
 * Server-side session store (AUDIT T2.1). Replaces the stateless HMAC token,
 * which could never be revoked: logout only cleared the cookie and a changed
 * password left every existing token valid until expiry. Now every session is a
 * DB row keyed by the SHA-256 of an opaque random cookie token; deleting the
 * row revokes it instantly, everywhere.
 */

export const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h absolute cap
/**
 * Idle timeout. `lastSeenAt` was already written on every request but never
 * consulted for expiry, so a cookie left in a browser stayed valid for the full
 * 24h regardless of inactivity — a shared or stolen laptop, or a token lifted by
 * an XSS in some dependency, kept working all day (AUDIT Zone A MED).
 *
 * 2h is comfortably longer than a working session with the panel open (the UI
 * polls /api/auth/check, which refreshes it) and short enough that a walk-away
 * closes the window.
 */
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000;
/** Skip a lastSeenAt write unless this much time has passed (avoid write/req). */
const LAST_SEEN_THROTTLE_MS = 60 * 1000;

/**
 * Parse a timestamp column that may be in either of the two shapes this table
 * contains.
 *
 * `createdAt` is filled by SQLite's `datetime('now')`, which yields
 * `YYYY-MM-DD HH:MM:SS` in **UTC** with no timezone marker. `new Date()` parses
 * that as LOCAL time, so on a host in UTC+3 every row looked three hours older
 * than it was — enough to make the idle check below expire every session on its
 * very first request. `lastSeenAt`, by contrast, we write ourselves as a proper
 * ISO string with `Z`.
 */
function parseDbTime(value: string): number {
  // Already ISO (has a `T`, and usually a `Z`/offset) → trust the parser.
  if (value.includes('T')) return Date.parse(value);
  return Date.parse(`${value.replace(' ', 'T')}Z`);
}

export interface CreatedSession {
  /** The raw token to place in the cookie — never stored server-side. */
  token: string;
  expiresAt: string;
  maxAgeSec: number;
}

export function createSession(
  db: DbClient,
  opts: {
    userAgent?: string | null;
    ip?: string | null;
    now?: number;
    /** Which account this session belongs to (task П4). */
    userId?: string | null;
  } = {},
): CreatedSession {
  const now = opts.now ?? Date.now();
  const token = randomBytes(32).toString('hex'); // 256-bit opaque secret
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();

  // `sessions.role` is deliberately NOT written (review M3): a role copied onto
  // the session goes stale the instant the account is promoted or demoted, and
  // authorisation reads `users.role` live anyway. The column stays at its
  // schema default; nothing reads it.
  db.insert(sessions)
    .values({
      tokenHash: hashToken(token),
      expiresAt,
      userAgent: opts.userAgent ?? null,
      ip: opts.ip ?? null,
      userId: opts.userId ?? null,
    })
    .run();

  return { token, expiresAt, maxAgeSec: Math.floor(SESSION_TTL_MS / 1000) };
}

export interface ActiveSession {
  id: string;
  /** Null only for a session created before migration 0027 backfilled it. */
  userId: string | null;
}

/**
 * Resolve a raw cookie token to a live session, or null. An expired row is
 * deleted on sight. Refreshes lastSeenAt at most once per throttle window.
 */
export function validateSession(
  db: DbClient,
  token: string | undefined,
  now: number = Date.now(),
): ActiveSession | null {
  if (!token) return null;
  const row = db
    .select()
    .from(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)))
    .get();
  if (!row) return null;

  if (new Date(row.expiresAt).getTime() <= now) {
    db.delete(sessions).where(eq(sessions.id, row.id)).run();
    return null;
  }

  // Idle expiry, measured from the last request (or creation for a brand-new
  // session that has not made a second request yet).
  const lastActivity = parseDbTime(row.lastSeenAt ?? row.createdAt);
  if (Number.isFinite(lastActivity) && now - lastActivity > SESSION_IDLE_MS) {
    db.delete(sessions).where(eq(sessions.id, row.id)).run();
    return null;
  }

  if (!row.lastSeenAt || now - new Date(row.lastSeenAt).getTime() > LAST_SEEN_THROTTLE_MS) {
    db.update(sessions)
      .set({ lastSeenAt: new Date(now).toISOString() })
      .where(eq(sessions.id, row.id))
      .run();
  }

  return { id: row.id, userId: row.userId };
}

/** Revoke a single session (logout). No-op if the token is unknown. */
export function revokeSession(db: DbClient, token: string | undefined): void {
  if (!token) return;
  db.delete(sessions)
    .where(eq(sessions.tokenHash, hashToken(token)))
    .run();
}

/** Revoke every session on the install. Reserved for install-wide events. */
export function revokeAllSessions(db: DbClient): number {
  return db.delete(sessions).run().changes;
}

/**
 * Revoke every session of ONE account (task П4).
 *
 * This is what "change your password" and "disable this account" now use.
 * Before accounts existed, both meant `revokeAllSessions` — with several people
 * logged in, an operator rotating their own password would have thrown the owner
 * out of the panel mid-deploy, and a disable would have been indistinguishable
 * from an outage for everyone else.
 *
 * `exceptToken` keeps the caller's own session alive, so changing your password
 * does not immediately log you out of the tab you changed it in.
 */
export function revokeSessionsForUser(db: DbClient, userId: string, exceptToken?: string): number {
  const keepHash = exceptToken ? hashToken(exceptToken) : null;
  const rows = db.select().from(sessions).where(eq(sessions.userId, userId)).all();
  let revoked = 0;
  for (const row of rows) {
    if (keepHash && row.tokenHash === keepHash) continue;
    revoked += db.delete(sessions).where(eq(sessions.id, row.id)).run().changes;
  }
  return revoked;
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  lastSeenAt: string | null;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  /** True for the session making the request — the UI must not offer "kill me". */
  current: boolean;
}

/**
 * Active sessions, for the panel's security page.
 *
 * The `ip`/`userAgent` columns existed from the start but nothing ever read
 * them, so an operator had no way to notice a second live session from an
 * unfamiliar address, and no way to kill one without changing the password and
 * logging every device out (AUDIT Zone A MED).
 */
export function listSessions(
  db: DbClient,
  currentToken?: string,
  now: number = Date.now(),
  /**
   * Scope to one account (task П4). The security page must show the caller
   * their OWN devices: with several accounts on the panel, an unscoped list
   * would let an operator enumerate — and, via DELETE, kill — the owner's
   * sessions from a page that exists to manage their own laptop.
   */
  userId?: string | null,
): SessionSummary[] {
  const currentHash = currentToken ? hashToken(currentToken) : null;
  return db
    .select()
    .from(sessions)
    .all()
    .filter((row) => parseDbTime(row.expiresAt) > now)
    .filter((row) => (userId ? row.userId === userId : true))
    .sort((a, b) => (b.lastSeenAt ?? b.createdAt).localeCompare(a.lastSeenAt ?? a.createdAt))
    .map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
      expiresAt: row.expiresAt,
      ip: row.ip,
      userAgent: row.userAgent,
      current: currentHash !== null && row.tokenHash === currentHash,
    }));
}

/**
 * Revoke one session by row id. Returns false for an unknown id.
 *
 * Takes an id rather than a token so the operator can kill a session they do
 * NOT hold the token for — which is the entire point.
 */
export function revokeSessionById(db: DbClient, id: string, userId?: string | null): boolean {
  // Scoped when a userId is given (task П4): the caller may only kill their own
  // devices, and an id they do not own must answer exactly like an id that does
  // not exist — otherwise DELETE becomes a probe for other people's sessions.
  if (userId) {
    const row = db.select().from(sessions).where(eq(sessions.id, id)).get();
    if (!row || row.userId !== userId) return false;
  }
  return db.delete(sessions).where(eq(sessions.id, id)).run().changes > 0;
}

/** Drop expired rows so the table doesn't grow unbounded. */
export function pruneExpiredSessions(db: DbClient, now: number = Date.now()): number {
  return db
    .delete(sessions)
    .where(lt(sessions.expiresAt, new Date(now).toISOString()))
    .run().changes;
}
