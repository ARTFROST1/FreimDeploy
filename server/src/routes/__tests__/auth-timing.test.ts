import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';

/**
 * Task П4, review I1 — the login must cost the same scrypt work whether the
 * account exists, is disabled, or simply had the wrong password.
 *
 * `security.md` invariant 13 claims exactly that, and the first cut of the route
 * did not honour it: `user ? await verifyPassword(...) : false` skipped ~50 ms
 * of derivation for an unknown account. A uniform error message means nothing
 * while the response time still answers "does `ivan` exist?".
 *
 * Timing itself is far too flaky to assert on in CI, so this pins the MECHANISM
 * instead: `verifyPassword` is called on every path, with a real hash when there
 * is one and with `DUMMY_PASSWORD_HASH` when there is not.
 */
vi.setConfig({ testTimeout: 30_000 });

// Wrap the real module so the route does its actual work and we can still count
// the calls. A stub returning `false` would pass the assertion while removing
// the very cost the invariant is about.
const verifySpy = vi.hoisted(() => vi.fn());
vi.mock('../../lib/crypto.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/crypto.js')>();
  return {
    ...actual,
    verifyPassword: (plain: string, stored: string) => {
      verifySpy(plain, stored);
      return actual.verifyPassword(plain, stored);
    },
  };
});

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

const REMOTE_ENV = { incoming: { socket: { remoteAddress: '203.0.113.9' } } };
const PASSWORD = 'correct horse battery staple';

// Imported AFTER vi.mock so the route picks up the wrapped module.
const { DUMMY_PASSWORD_HASH, hashPassword } = await import('../../lib/crypto.js');
const authRoutes = (await import('../auth.js')).default;
const { createUser, ensureOwnerUser, updateUser } = await import('../../services/user-service.js');
const { setSetting } = await import('../../services/settings-service.js');

async function makeApp() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  setSetting(db, 'session_secret', 'marker');
  ensureOwnerUser(db, await hashPassword(PASSWORD));

  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('/api/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/api/auth', authRoutes);
  return { app, db };
}

describe('login does the same scrypt work on every path (invariant 13)', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    verifySpy.mockClear();
    ({ app, db } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  // `username` по умолчанию: с F-25 поле обязательно, а этот файл про равенство
  // РАБОТЫ на всех путях — пустое имя отвергается схемой ещё до scrypt и к теме
  // отношения не имеет.
  const post = (body: Record<string, unknown>) =>
    app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'owner', ...body }),
      },
      REMOTE_ENV,
    );

  it('verifies a password even for an account that does NOT exist', async () => {
    const res = await post({ username: 'nosuchuser', password: PASSWORD });
    expect(res.status).toBe(401);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    // Against the constant that matches nothing — the work happens, the result
    // is thrown away.
    expect(verifySpy).toHaveBeenCalledWith(PASSWORD, DUMMY_PASSWORD_HASH);
  });

  it('verifies a password even for a DISABLED account, against its real hash', async () => {
    const { user } = await createUser(db, {
      username: 'ivan',
      role: 'admin',
      password: 'ivan-passphrase-1234',
    });
    updateUser(db, user.id, { disabled: true });
    verifySpy.mockClear();

    const res = await post({ username: 'ivan', password: 'ivan-passphrase-1234' });
    expect(res.status).toBe(401);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    // The real hash, not the dummy: a disabled account must not become cheap to
    // probe just because the answer is already decided.
    expect(verifySpy.mock.calls[0]![1]).not.toBe(DUMMY_PASSWORD_HASH);
  });

  it('verifies exactly once on the ordinary wrong-password path too', async () => {
    await post({ password: 'definitely-not-it' });
    expect(verifySpy).toHaveBeenCalledTimes(1);
  });

  it('does NO scrypt work while the account is locked out (the cheap gate stays cheap)', async () => {
    // Invariant 7: the lockout precedes scrypt precisely so a locked-out
    // attacker cannot use login as a CPU-exhaustion primitive. Making every
    // path equal must not accidentally undo that.
    const { LOCKOUT_THRESHOLD } = await import('../../services/login-attempt-service.js');
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await post({ password: 'wrong' });
    verifySpy.mockClear();

    const locked = await post({ password: 'wrong' });
    expect(locked.status).toBe(429);
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('the dummy hash is well-formed and matches nothing', async () => {
    const actual = await import('../../lib/crypto.js');
    // Same shape as a real stored hash (32 hex salt : 128 hex digest), so
    // verifyPassword takes the full derivation path rather than bailing at the
    // parse step — which would silently reintroduce the fast branch.
    expect(DUMMY_PASSWORD_HASH).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(await actual.verifyPassword(PASSWORD, DUMMY_PASSWORD_HASH)).toBe(false);
    expect(await actual.verifyPassword('', DUMMY_PASSWORD_HASH)).toBe(false);
  });
});
