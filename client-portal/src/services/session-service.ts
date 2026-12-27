import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNull, ne } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { portalSessions } from '../db/schema.js';

/**
 * Stateful, revocable portal sessions.
 *
 * The cookie carries an OPAQUE 32-byte random token. Only its SHA-256 is
 * stored (as `portal_sessions.id`), so the row is a verifier, not a
 * credential: a dump of portal.db yields no usable session. Three audit
 * findings collapse into this one table —
 *   • H-9 «сессии портала не отзываются» (logout/reset left cookies alive),
 *   • no idle timeout (24h absolute only),
 *   • no way to list or kill a client's sessions.
 */

/** Hard deadline from creation. Re-login required past it, however active. */
export const ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1000;
/** Inactivity deadline, measured from `last_seen_at`. */
export const IDLE_TTL_MS = 2 * 60 * 60 * 1000;
/**
 * `last_seen_at` is only rewritten when it is at least this stale. Without the
 * throttle every authenticated request — including the editor's 3-second
 * deploy-status poll — would be an UPDATE, i.e. a WAL write per poll per
 * client, for a value whose only consumer is a 2-hour comparison.
 */
export const LAST_SEEN_THROTTLE_MS = 60_000;

/** SHA-256 hex of a session token — the primary key of `portal_sessions`. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface CreatedSession {
  /** The secret that goes in the cookie. Never persisted. */
  token: string;
  /** `hashSessionToken(token)` — the row's primary key. */
  id: string;
  expiresAt: string;
}

export interface SessionSummary {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string;
  userAgent: string;
}

export interface ValidatedSession {
  clientId: string;
  sessionId: string;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function createSession(
  db: DbClient,
  clientId: string,
  meta: { ip?: string; userAgent?: string; now?: number } = {},
): CreatedSession {
  const now = meta.now ?? Date.now();
  const token = randomBytes(32).toString('hex');
  const id = hashSessionToken(token);
  const expiresAt = iso(now + ABSOLUTE_TTL_MS);

  db.insert(portalSessions)
    .values({
      id,
      clientId,
      createdAt: iso(now),
      lastSeenAt: iso(now),
      expiresAt,
      // Truncated: both are attacker-influenced strings that only ever get
      // shown back to the owner in a session list.
      ip: (meta.ip ?? '').slice(0, 64),
      userAgent: (meta.userAgent ?? '').slice(0, 256),
    })
    .run();

  return { token, id, expiresAt };
}

/**
 * Looks the token's row up and enforces both deadlines. Returns null for
 * anything that isn't a live session — unknown token, revoked, past its
 * absolute expiry, or idle too long — and DELETES the row in the expired/idle
 * cases so the table doesn't accumulate dead sessions (there is no cron here).
 * A revoked row is kept: it's the audit trail of a deliberate kill.
 *
 * Side effect on success: `last_seen_at` is refreshed, at most once per
 * `LAST_SEEN_THROTTLE_MS` (see that constant).
 */
export function validateSession(
  db: DbClient,
  token: string,
  now: number = Date.now(),
): ValidatedSession | null {
  if (!token) return null;
  const id = hashSessionToken(token);
  const row = db.select().from(portalSessions).where(eq(portalSessions.id, id)).get();
  if (!row) return null;
  if (row.revokedAt) return null;

  const expiresAt = Date.parse(row.expiresAt);
  const lastSeenAt = Date.parse(row.lastSeenAt);
  // An unparseable timestamp can only come from a hand-edited row; treat it as
  // dead rather than as "never expires".
  if (!Number.isFinite(expiresAt) || !Number.isFinite(lastSeenAt)) {
    db.delete(portalSessions).where(eq(portalSessions.id, id)).run();
    return null;
  }
  if (now >= expiresAt || now - lastSeenAt >= IDLE_TTL_MS) {
    db.delete(portalSessions).where(eq(portalSessions.id, id)).run();
    return null;
  }

  if (now - lastSeenAt >= LAST_SEEN_THROTTLE_MS) {
    db.update(portalSessions)
      .set({ lastSeenAt: iso(now) })
      .where(eq(portalSessions.id, id))
      .run();
  }

  return { clientId: row.clientId, sessionId: id };
}

/**
 * Logout. Deletes the row outright — a logged-out session has nothing to audit
 * and the cookie is worthless the moment its row is gone (the previous
 * implementation only cleared the cookie, so a copy of it kept working).
 * Returns whether a row was actually removed.
 */
export function revokeSession(db: DbClient, token: string): boolean {
  const id = hashSessionToken(token);
  return revokeSessionById(db, id);
}

/** Same as `revokeSession` but for a caller that already has the row's id. */
export function revokeSessionById(db: DbClient, sessionId: string): boolean {
  const deleted = db
    .delete(portalSessions)
    .where(eq(portalSessions.id, sessionId))
    .returning({ id: portalSessions.id })
    .get();
  return deleted !== undefined;
}

/**
 * Kills every live session of a client — the operation a password reset and an
 * owner-initiated «выкинуть со всех устройств» both need. Marks rather than
 * deletes, so the kill stays visible in the table.
 *
 * `exceptSessionId` keeps the caller's own session alive; that is what a
 * self-service password change wants (change the password, drop every OTHER
 * device, stay logged in here).
 *
 * Returns the number of sessions revoked.
 */
export function revokeAllForClient(
  db: DbClient,
  clientId: string,
  options: { exceptSessionId?: string; now?: number } = {},
): number {
  const now = options.now ?? Date.now();
  const conditions = [eq(portalSessions.clientId, clientId), isNull(portalSessions.revokedAt)];
  if (options.exceptSessionId) conditions.push(ne(portalSessions.id, options.exceptSessionId));

  const revoked = db
    .update(portalSessions)
    .set({ revokedAt: iso(now) })
    .where(and(...conditions))
    .returning({ id: portalSessions.id })
    .all();
  return revoked.length;
}

/** A client's not-yet-revoked sessions, newest first. No token material. */
export function listSessions(db: DbClient, clientId: string): SessionSummary[] {
  return db
    .select({
      id: portalSessions.id,
      createdAt: portalSessions.createdAt,
      lastSeenAt: portalSessions.lastSeenAt,
      expiresAt: portalSessions.expiresAt,
      ip: portalSessions.ip,
      userAgent: portalSessions.userAgent,
    })
    .from(portalSessions)
    .where(and(eq(portalSessions.clientId, clientId), isNull(portalSessions.revokedAt)))
    .orderBy(desc(portalSessions.createdAt))
    .all();
}
