import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { sessions } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  createSession,
  validateSession,
  revokeSession,
  revokeAllSessions,
  pruneExpiredSessions,
  SESSION_TTL_MS,
} from '../session-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

// AUDIT T2.1 — DB-backed sessions with instant revocation.
describe('session-service', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('creates a session and validates its token', () => {
    const { token } = createSession(db, { userId: null });
    const session = validateSession(db, token);
    // `role` is gone from the returned shape (task П4, review M3): a role copied
    // onto the session goes stale the moment the account is promoted or demoted,
    // and authorisation reads `users.role` live. What a session identifies is
    // WHO, not what they may do.
    expect(session).toMatchObject({ userId: null });
    expect(session).not.toHaveProperty('role');
    expect(session?.id).toBeTruthy();
  });

  it('stores only the token HASH, never the raw token', () => {
    const { token } = createSession(db);
    const row = db.select().from(sessions).get();
    expect(row?.tokenHash).toBeTruthy();
    expect(row?.tokenHash).not.toBe(token); // hashed, not the raw secret
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it('rejects an unknown or empty token', () => {
    createSession(db);
    expect(validateSession(db, 'not-a-real-token')).toBeNull();
    expect(validateSession(db, undefined)).toBeNull();
  });

  it('revokeSession logs out that token immediately', () => {
    const { token } = createSession(db);
    expect(validateSession(db, token)).not.toBeNull();
    revokeSession(db, token);
    expect(validateSession(db, token)).toBeNull();
  });

  it('revokeAllSessions logs out every device (password change)', () => {
    const a = createSession(db);
    const b = createSession(db);
    const removed = revokeAllSessions(db);
    expect(removed).toBe(2);
    expect(validateSession(db, a.token)).toBeNull();
    expect(validateSession(db, b.token)).toBeNull();
  });

  it('treats an expired session as invalid and deletes it', () => {
    // Backdate creation so the session is already past its TTL.
    const past = Date.now() - SESSION_TTL_MS - 1000;
    const { token } = createSession(db, { now: past });
    expect(validateSession(db, token)).toBeNull();
    expect(db.select().from(sessions).all()).toHaveLength(0); // swept on sight
  });

  it('pruneExpiredSessions drops only the expired rows', () => {
    createSession(db, { now: Date.now() - SESSION_TTL_MS - 1000 }); // expired
    const live = createSession(db); // fresh
    const pruned = pruneExpiredSessions(db);
    expect(pruned).toBe(1);
    expect(validateSession(db, live.token)).not.toBeNull();
  });

  it('refreshes lastSeenAt on validation', () => {
    const { token } = createSession(db);
    expect(db.select().from(sessions).get()?.lastSeenAt).toBeNull();
    validateSession(db, token);
    expect(db.select().from(sessions).get()?.lastSeenAt).toBeTruthy();
  });

  it('two logins produce two independent sessions', () => {
    const a = createSession(db);
    const b = createSession(db);
    expect(a.token).not.toBe(b.token);
    revokeSession(db, a.token);
    // Revoking one leaves the other alive.
    expect(validateSession(db, a.token)).toBeNull();
    expect(validateSession(db, b.token)).not.toBeNull();
  });
});
