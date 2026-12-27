import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import {
  ABSOLUTE_TTL_MS,
  IDLE_TTL_MS,
  LAST_SEEN_THROTTLE_MS,
  createSession,
  hashSessionToken,
  listSessions,
  revokeAllForClient,
  revokeSession,
  validateSession,
} from '../session-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const T0 = Date.parse('2026-07-30T12:00:00.000Z');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  for (const id of ['client1', 'client2']) {
    db.insert(schema.portalClients)
      .values({
        id,
        email: `${id}@example.com`,
        passwordHash: 'unused',
        frostdeployBaseUrl: 'http://localhost:9000',
        frostdeployProjectId: 'proj1',
        frostdeployApiKeyEncrypted: 'unused',
        githubPatEncrypted: 'unused',
        repoOwner: 'acme',
        repoName: 'demo',
        branch: 'main',
        siteUrl: 'https://demo.example.com',
      })
      .run();
  }
  return db;
}

describe('session-service', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  describe('createSession', () => {
    it('stores only the sha256 of the token, never the token itself', () => {
      const { token, id } = createSession(db, 'client1', { now: T0 });

      expect(token).toMatch(/^[0-9a-f]{64}$/); // 32 random bytes, hex
      expect(id).toBe(hashSessionToken(token));

      const row = db.select().from(schema.portalSessions).all()[0]!;
      expect(row.id).toBe(id);
      // The audit's H-1 scenario: a readable portal.db must not hand out live
      // sessions. The row is a verifier, not a credential.
      expect(JSON.stringify(row)).not.toContain(token);
    });

    it('writes explicit ISO-8601 UTC timestamps, not SQLite local-time strings', () => {
      createSession(db, 'client1', { now: T0 });
      const row = db.select().from(schema.portalSessions).all()[0]!;

      // `datetime('now')` renders "YYYY-MM-DD HH:MM:SS", which Date.parse reads
      // as LOCAL time — a session deadline would silently shift by the host's
      // UTC offset.
      expect(row.createdAt).toBe(new Date(T0).toISOString());
      expect(row.expiresAt).toBe(new Date(T0 + ABSOLUTE_TTL_MS).toISOString());
      expect(Date.parse(row.expiresAt)).toBe(T0 + ABSOLUTE_TTL_MS);
    });

    it('truncates the attacker-supplied ip / user-agent it stores', () => {
      createSession(db, 'client1', {
        now: T0,
        ip: 'x'.repeat(500),
        userAgent: 'y'.repeat(5000),
      });
      const row = db.select().from(schema.portalSessions).all()[0]!;
      expect(row.ip).toHaveLength(64);
      expect(row.userAgent).toHaveLength(256);
    });
  });

  describe('validateSession', () => {
    it('accepts a live session and reports its client', () => {
      const { token, id } = createSession(db, 'client1', { now: T0 });
      expect(validateSession(db, token, T0 + 1000)).toEqual({ clientId: 'client1', sessionId: id });
    });

    it('rejects an unknown token', () => {
      createSession(db, 'client1', { now: T0 });
      expect(validateSession(db, 'f'.repeat(64), T0)).toBeNull();
      expect(validateSession(db, '', T0)).toBeNull();
    });

    it('enforces the 12h absolute deadline however active the session was', () => {
      const { token } = createSession(db, 'client1', { now: T0 });

      // Kept deliberately warm — a request just inside the idle window, five
      // times over, which is ~10h of continuous use.
      let now = T0;
      for (let i = 0; i < 5; i++) {
        now += IDLE_TTL_MS - 60_000;
        expect(validateSession(db, token, now)).not.toBeNull();
      }
      expect(now).toBeLessThan(T0 + ABSOLUTE_TTL_MS);

      // …and dead the moment the absolute deadline passes anyway. That is the
      // property the absolute TTL exists for: activity cannot extend a session
      // indefinitely.
      expect(validateSession(db, token, T0 + ABSOLUTE_TTL_MS)).toBeNull();
    });

    it('enforces the 2h idle deadline', () => {
      const { token } = createSession(db, 'client1', { now: T0 });
      expect(validateSession(db, token, T0 + IDLE_TTL_MS - 1)).not.toBeNull();

      const second = createSession(db, 'client2', { now: T0 });
      expect(validateSession(db, second.token, T0 + IDLE_TTL_MS)).toBeNull();
    });

    it('deletes the row for an expired/idle session, so the table cannot accumulate dead ones', () => {
      const { token } = createSession(db, 'client1', { now: T0 });
      expect(validateSession(db, token, T0 + ABSOLUTE_TTL_MS)).toBeNull();
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    });

    it('treats an unparseable timestamp as dead rather than as "never expires"', () => {
      const { token, id } = createSession(db, 'client1', { now: T0 });
      db.update(schema.portalSessions)
        .set({ expiresAt: 'not a date' })
        .where(eq(schema.portalSessions.id, id))
        .run();

      expect(validateSession(db, token, T0 + 1000)).toBeNull();
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    });

    it('refreshes last_seen_at, but at most once per throttle window', () => {
      const { token, id } = createSession(db, 'client1', { now: T0 });
      const readLastSeen = () =>
        db.select().from(schema.portalSessions).where(eq(schema.portalSessions.id, id)).get()!
          .lastSeenAt;

      const initial = readLastSeen();
      // Inside the throttle window: no write. (Without this, the editor's
      // 3-second deploy-status poll would be one WAL write per poll per client.)
      validateSession(db, token, T0 + LAST_SEEN_THROTTLE_MS - 1);
      expect(readLastSeen()).toBe(initial);

      validateSession(db, token, T0 + LAST_SEEN_THROTTLE_MS);
      expect(readLastSeen()).toBe(new Date(T0 + LAST_SEEN_THROTTLE_MS).toISOString());
    });

    it('rejects a revoked session', () => {
      const { token } = createSession(db, 'client1', { now: T0 });
      revokeAllForClient(db, 'client1', { now: T0 });
      expect(validateSession(db, token, T0 + 1000)).toBeNull();
    });
  });

  describe('revokeSession (logout)', () => {
    it('deletes the row, so a copied cookie stops working immediately', () => {
      const { token } = createSession(db, 'client1', { now: T0 });
      expect(revokeSession(db, token)).toBe(true);
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
      expect(validateSession(db, token, T0 + 1000)).toBeNull();
    });

    it('reports false for a token with no row', () => {
      expect(revokeSession(db, 'a'.repeat(64))).toBe(false);
    });
  });

  describe('revokeAllForClient', () => {
    it('kills every live session of that client and nobody else’s', () => {
      const a1 = createSession(db, 'client1', { now: T0 });
      const a2 = createSession(db, 'client1', { now: T0 });
      const b1 = createSession(db, 'client2', { now: T0 });

      expect(revokeAllForClient(db, 'client1', { now: T0 })).toBe(2);
      expect(validateSession(db, a1.token, T0 + 1)).toBeNull();
      expect(validateSession(db, a2.token, T0 + 1)).toBeNull();
      expect(validateSession(db, b1.token, T0 + 1)).not.toBeNull();
    });

    it('can spare the caller’s own session — what a self-service password change wants', () => {
      const mine = createSession(db, 'client1', { now: T0 });
      const other = createSession(db, 'client1', { now: T0 });

      expect(revokeAllForClient(db, 'client1', { exceptSessionId: mine.id, now: T0 })).toBe(1);
      expect(validateSession(db, mine.token, T0 + 1)).not.toBeNull();
      expect(validateSession(db, other.token, T0 + 1)).toBeNull();
    });

    it('is idempotent — a second call revokes nothing more', () => {
      createSession(db, 'client1', { now: T0 });
      expect(revokeAllForClient(db, 'client1', { now: T0 })).toBe(1);
      expect(revokeAllForClient(db, 'client1', { now: T0 })).toBe(0);
    });
  });

  describe('listSessions', () => {
    it('lists only live sessions and never any token material', () => {
      const live = createSession(db, 'client1', { now: T0, ip: '203.0.113.7', userAgent: 'UA' });
      const doomed = createSession(db, 'client1', { now: T0 });
      revokeAllForClient(db, 'client1', { exceptSessionId: live.id, now: T0 });

      const sessions = listSessions(db, 'client1');
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.id).toBe(live.id);
      expect(sessions[0]!.ip).toBe('203.0.113.7');
      expect(JSON.stringify(sessions)).not.toContain(live.token);
      expect(JSON.stringify(sessions)).not.toContain(doomed.token);
    });
  });

  it('cascades sessions away when the client is deleted', () => {
    const { token } = createSession(db, 'client1', { now: T0 });
    db.delete(schema.portalClients).where(eq(schema.portalClients.id, 'client1')).run();

    expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    expect(validateSession(db, token, T0 + 1)).toBeNull();
  });
});
