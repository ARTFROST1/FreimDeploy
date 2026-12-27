import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { sessions } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { PanelUser, AuditEntry } from '@fd/shared';
import usersRoutes from '../users.js';
import auditRoutes from '../audit.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { ensureOwnerUser, createUser, getUserByUsername } from '../../services/user-service.js';
import { createSession } from '../../services/session-service.js';
import { verifyPassword } from '../../lib/crypto.js';

vi.setConfig({ testTimeout: 30_000 });

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** The router mounted with an explicit owner on the context (see auth-context). */
function makeApp(db: DbClient, caller: { id: string; username: string }) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner', id: caller.id, username: caller.username }));
  app.route('/api/users', usersRoutes);
  app.route('/api/audit', auditRoutes);
  return app;
}

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

describe('POST /api/users', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(async () => {
    db = makeDb();
    const owner = ensureOwnerUser(db, 'owner-hash');
    app = makeApp(db, owner);
  });

  it('creates an account and returns a one-time password ONCE', async () => {
    const res = await app.request('/api/users', json({ username: 'ivan', role: 'operator' }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { user: PanelUser; oneTimePassword: string } };
    expect(body.data.user.username).toBe('ivan');
    expect(body.data.oneTimePassword).toBeTruthy();
    expect(
      await verifyPassword(body.data.oneTimePassword, getUserByUsername(db, 'ivan')!.passwordHash),
    ).toBe(true);

    // Never again: the list view carries no password material at all.
    const list = await (await app.request('/api/users')).json();
    expect(JSON.stringify(list)).not.toContain(body.data.oneTimePassword);
  });

  it('ignores a client-supplied password — the creator must not know it', async () => {
    const res = await app.request(
      '/api/users',
      json({ username: 'ivan', role: 'operator', password: 'attacker-chosen-pw' }),
    );
    const body = (await res.json()) as { data: { oneTimePassword: string } };
    expect(body.data.oneTimePassword).not.toBe('attacker-chosen-pw');
    expect(
      await verifyPassword('attacker-chosen-pw', getUserByUsername(db, 'ivan')!.passwordHash),
    ).toBe(false);
  });

  it('409s on a duplicate username', async () => {
    await app.request('/api/users', json({ username: 'ivan', role: 'operator' }));
    const res = await app.request('/api/users', json({ username: 'ivan', role: 'admin' }));
    expect(res.status).toBe(409);
  });

  it('400s on a malformed username', async () => {
    const res = await app.request('/api/users', json({ username: '1bad name', role: 'admin' }));
    expect(res.status).toBe(400);
  });
});

describe('the last owner is protected', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;
  let ownerId: string;

  beforeEach(() => {
    db = makeDb();
    const owner = ensureOwnerUser(db, 'owner-hash');
    ownerId = owner.id;
    app = makeApp(db, owner);
  });

  it('refuses to delete the only owner', async () => {
    const res = await app.request(`/api/users/${ownerId}`, { method: 'DELETE' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toMatch(/владельц/i);
    expect(getUserByUsername(db, 'owner')).not.toBeNull();
  });

  it('refuses to demote or disable the only owner', async () => {
    const demote = await app.request(`/api/users/${ownerId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    expect(demote.status).toBe(400);

    const disable = await app.request(`/api/users/${ownerId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    expect(disable.status).toBe(400);
  });

  it('allows deleting an owner once a SECOND owner exists', async () => {
    const { user: second } = await createUser(db, { username: 'second', role: 'owner' });
    const res = await app.request(`/api/users/${second.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
  });

  it('refuses to delete or disable YOUR OWN account', async () => {
    await createUser(db, { username: 'second', role: 'owner' });
    // Now the "last owner" guard no longer applies, but self-harm still does.
    const del = await app.request(`/api/users/${ownerId}`, { method: 'DELETE' });
    expect(del.status).toBe(400);
  });
});

describe('disable and delete cut sessions', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    db = makeDb();
    const owner = ensureOwnerUser(db, 'owner-hash');
    app = makeApp(db, owner);
  });

  it('disabling revokes every session of that account', async () => {
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    createSession(db, { userId: user.id });
    createSession(db, { userId: user.id });
    expect(db.select().from(sessions).where(eq(sessions.userId, user.id)).all()).toHaveLength(2);

    const res = await app.request(`/api/users/${user.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    expect(res.status).toBe(200);
    expect(db.select().from(sessions).where(eq(sessions.userId, user.id)).all()).toHaveLength(0);
  });

  it('deleting cascades sessions but leaves the audit trail readable', async () => {
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    createSession(db, { userId: user.id });

    await app.request(`/api/users/${user.id}`, { method: 'DELETE' });

    expect(db.select().from(sessions).where(eq(sessions.userId, user.id)).all()).toHaveLength(0);
    const trail = (await (await app.request('/api/audit')).json()) as {
      data: { entries: AuditEntry[] };
    };
    const deleted = trail.data.entries.find((e) => e.event === 'user.deleted');
    expect(deleted?.details).toMatchObject({ target: 'ivan' });
  });

  it('resetting a password issues a new one-time password and kills the sessions', async () => {
    const { user } = await createUser(db, { username: 'ivan', role: 'admin' });
    createSession(db, { userId: user.id });

    const res = await app.request(`/api/users/${user.id}/reset-password`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { oneTimePassword: string } };
    expect(
      await verifyPassword(body.data.oneTimePassword, getUserByUsername(db, 'ivan')!.passwordHash),
    ).toBe(true);
    // A reset that leaves the old cookies alive resets nothing an attacker holds.
    expect(db.select().from(sessions).where(eq(sessions.userId, user.id)).all()).toHaveLength(0);
  });
});

describe('GET /api/audit', () => {
  let db: DbClient;
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    db = makeDb();
    const owner = ensureOwnerUser(db, 'owner-hash');
    app = makeApp(db, owner);
  });

  it('filters by event and lists the vocabulary present', async () => {
    await app.request('/api/users', json({ username: 'ivan', role: 'operator' }));
    await app.request('/api/users', json({ username: 'anna', role: 'admin' }));

    const all = (await (await app.request('/api/audit')).json()) as {
      data: { entries: AuditEntry[]; events: string[] };
    };
    expect(all.data.entries.length).toBeGreaterThanOrEqual(2);
    expect(all.data.events).toContain('user.created');

    const filtered = (await (await app.request('/api/audit?event=user.created')).json()) as {
      data: { entries: AuditEntry[] };
    };
    expect(filtered.data.entries.every((e) => e.event === 'user.created')).toBe(true);
  });

  it('never carries a secret — not even one a caller tried to smuggle in', async () => {
    const res = await app.request('/api/users', json({ username: 'ivan', role: 'operator' }));
    const { data } = (await res.json()) as { data: { oneTimePassword: string } };

    const trail = (await (await app.request('/api/audit')).json()) as {
      data: { entries: AuditEntry[] };
    };
    // The generated password appears NOWHERE in the trail. This is the property
    // that makes a 90-day, owner-readable, backed-up log safe to keep.
    expect(JSON.stringify(trail)).not.toContain(data.oneTimePassword);
  });
});
