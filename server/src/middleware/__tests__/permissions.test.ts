import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { sessions } from '@fd/db';
import type { DbClient } from '@fd/db';
import { eq } from 'drizzle-orm';
import { authMiddleware } from '../auth.js';
import { requirePermission } from '../permissions.js';
import serversRoutes from '../../routes/servers.js';
import { createDeploysRouter } from '../../routes/deploys.js';
import usersRoutes from '../../routes/users.js';
import { hashPassword } from '../../lib/crypto.js';
import { setSetting } from '../../services/settings-service.js';
import { createUser, ensureOwnerUser, updateUser } from '../../services/user-service.js';
import { createSession } from '../../services/session-service.js';
import type { WorkerRuntime } from '../../queue/worker-bootstrap.js';

/**
 * Task П4. The role gate is exercised through the REAL middleware stack
 * (session → user resolution → permission), not by calling `roleHasPermission`
 * directly: the interesting failures are the ones where a gate exists but never
 * runs, or runs with nobody on the context.
 */
vi.setConfig({ testTimeout: 30_000 });

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const runtimeStub = {
  controller: { wake: () => {} },
} as unknown as WorkerRuntime;

async function makeApp() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  setSetting(db, 'session_secret', 'marker');
  const owner = ensureOwnerUser(db, await hashPassword('correct horse battery staple'));

  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('/api/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/api/*', authMiddleware);
  app.route('/api/servers', serversRoutes);
  app.route('/api/projects', createDeploysRouter(runtimeStub));
  app.route('/api/users', usersRoutes);
  app.get('/api/anything', requirePermission('view'), (c) => c.json({ success: true }));
  return { app, db, owner };
}

/** A live cookie for a freshly created account of the given role. */
async function cookieFor(db: DbClient, username: string, role: 'owner' | 'admin' | 'operator') {
  const { user } = await createUser(db, { username, role });
  const { token } = createSession(db, { userId: user.id });
  return { cookie: `fd_session=${token}`, user };
}

describe('requirePermission — the role gate through the real stack', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;

  beforeEach(async () => {
    ({ app, db } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('an operator cannot create a server (403 FORBIDDEN, not 401)', async () => {
    const { cookie } = await cookieFor(db, 'operator1', 'operator');
    const res = await app.request('/api/servers', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'srv', host: '198.51.100.7', sshUser: 'root' }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string; message: string } };
    // 403, never 401: a 401 would bounce the client to /login over an
    // authorisation problem (ui.md invariant 3).
    expect(body.error.code).toBe('FORBIDDEN');
    expect(body.error.message).toMatch(/[А-Яа-я]/);
  });

  it('an operator CAN reach the deploy route (its gate is `deploy`, not manage_*)', async () => {
    const { cookie } = await cookieFor(db, 'operator2', 'operator');
    const res = await app.request('/api/projects/no-such-project/deploy', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    // 404 means the permission gate passed and the handler ran — the project is
    // simply not there. A 403 would mean the gate refused.
    expect(res.status).toBe(404);
  });

  it('an admin cannot touch accounts, an owner can', async () => {
    const { cookie: adminCookie } = await cookieFor(db, 'admin1', 'admin');
    expect((await app.request('/api/users', { headers: { cookie: adminCookie } })).status).toBe(
      403,
    );

    const { cookie: ownerCookie } = await cookieFor(db, 'owner2', 'owner');
    expect((await app.request('/api/users', { headers: { cookie: ownerCookie } })).status).toBe(
      200,
    );
  });

  it('an admin CAN manage servers (that is the whole point of the role)', async () => {
    const { cookie } = await cookieFor(db, 'admin2', 'admin');
    expect((await app.request('/api/servers', { headers: { cookie } })).status).toBe(200);
  });

  it('every role gets `view`', async () => {
    for (const role of ['owner', 'admin', 'operator'] as const) {
      const { cookie } = await cookieFor(db, `viewer${role}`, role);
      expect((await app.request('/api/anything', { headers: { cookie } })).status).toBe(200);
    }
  });

  it('no session at all is 401 SESSION_EXPIRED, not 403', async () => {
    const res = await app.request('/api/anything');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SESSION_EXPIRED');
  });

  it('a role string the panel does not know holds NOTHING', async () => {
    // A database restored from a newer panel can carry a role this build has
    // never heard of. It must not fall through to "allowed".
    const { user } = await createUser(db, { username: 'futureuser', role: 'operator' });
    db.update(schema.users).set({ role: 'superadmin' }).where(eq(schema.users.id, user.id)).run();
    const { token } = createSession(db, { userId: user.id });
    const res = await app.request('/api/anything', { headers: { cookie: `fd_session=${token}` } });
    expect(res.status).toBe(403);
  });
});

describe('disabling an account cuts it off immediately', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;

  beforeEach(async () => {
    ({ app, db } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it('the very next request after a disable is 401, and the session row is gone', async () => {
    const { cookie, user } = await cookieFor(db, 'tempstaff', 'admin');
    expect((await app.request('/api/anything', { headers: { cookie } })).status).toBe(200);

    updateUser(db, user.id, { disabled: true });

    const res = await app.request('/api/anything', { headers: { cookie } });
    expect(res.status).toBe(401);
    // Not just refused — revoked. A "disabled" account whose cookie is merely
    // rejected while the row lingers would come back to life if the account
    // were ever re-enabled.
    expect(db.select().from(sessions).where(eq(sessions.userId, user.id)).all()).toHaveLength(0);
  });
});

describe('a session with no account attached is dead, not privileged', () => {
  it('userId = null answers 401 instead of falling back to the owner', async () => {
    // Review finding on the first cut of this task: a null `userId` fell back to
    // the owner row, so ANY session row without one — written by a stale
    // process, restored from a database, produced by a future bug — silently
    // received the maximum privilege set. Migration 0027 backfills every real
    // session, so there is no legitimate null to be compatible with.
    const { app, db } = await makeApp();
    const { token } = createSession(db, { userId: null });
    const res = await app.request('/api/anything', { headers: { cookie: `fd_session=${token}` } });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SESSION_EXPIRED');
  });
});
