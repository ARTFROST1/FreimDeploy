import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { sessions } from '@fd/db';
import type { DbClient } from '@fd/db';
import authRoutes from '../auth.js';
import { authMiddleware } from '../../middleware/auth.js';
import { hashPassword } from '../../lib/crypto.js';
import { setSetting } from '../../services/settings-service.js';
import { issueChallenge, solveChallenge, __resetSpentChallenges } from '../../lib/pow-captcha.js';
import { beginTotpSetup, enableTotp } from '../../services/totp-service.js';
import { createUser, ensureOwnerUser, updateUser } from '../../services/user-service.js';
import { listAudit } from '../../services/audit-service.js';
import { totpCode } from '../../lib/totp.js';
import { LOCKOUT_THRESHOLD } from '../../services/login-attempt-service.js';
import { SESSION_IDLE_MS, validateSession } from '../../services/session-service.js';

// AUDIT T2.1 — end-to-end: a logged-out (or revoked) cookie is rejected by the
// auth middleware immediately, which the old stateless token could not do.
// Extended for the 2026-07-30 hardening: PoW captcha, persistent lockout, TOTP.

// Every login here runs a REAL argon2 hash (that is the point — the lockout and
// the timing-safe compare are what's under test), and the lockout cases run
// LOCKOUT_THRESHOLD of them back to back. Deliberately expensive work, so
// vitest's default 5s has no margin left under full-suite parallel load.
vi.setConfig({ testTimeout: 30_000 });

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
const PASSWORD = 'correct horse battery staple';

// The TOTP secret is stored encrypted like every other secret setting, so these
// tests need a key. Any 32-byte hex value works; secret loading is fail-closed
// by design (see settings-service.getEncryptionKey).
process.env.ENCRYPTION_KEY ??= 'a'.repeat(64);

/**
 * Hono's `app.request(input, init, Env)` lets us supply the same `env` shape
 * @hono/node-server provides, so the socket-peer trust logic can be exercised
 * for real instead of being stubbed.
 */
const LOOPBACK_ENV = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
const REMOTE_ENV = { incoming: { socket: { remoteAddress: '203.0.113.9' } } };

async function makeApp() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  const passwordHash = await hashPassword(PASSWORD);
  // Both sides, exactly as the setup wizard writes them (task П4): the `owner`
  // row is what login reads, `settings.admin_password_hash` is the rollback
  // shadow. Migrations here run on an empty database, so the 0027 backfill has
  // nothing to copy — the wizard's `ensureOwnerUser` is what creates the row.
  setSetting(db, 'admin_password_hash', passwordHash);
  setSetting(db, 'session_secret', 'marker-not-used-for-tokens');
  const owner = ensureOwnerUser(db, passwordHash);

  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('/api/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('/api/*', authMiddleware);
  app.route('/api/auth', authRoutes);
  app.get('/api/protected', (c) => c.json({ success: true }));
  return { app, db, owner };
}

function cookieFrom(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0]!;
}

/** A freshly solved, single-use PoW payload. Difficulty is the server default. */
function freshPow() {
  const c = issueChallenge(8);
  return { ...c, solution: solveChallenge(c.challenge, c.difficulty) };
}

describe('auth flow (DB sessions)', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];

  beforeEach(async () => {
    __resetSpentChallenges();
    // PoW is exercised in its own describe below; keep it out of the way here so
    // these cases stay about sessions.
    process.env.FD_REQUIRE_POW = '0';
    ({ app } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  const login = (password: string) =>
    app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // Имя обязательно с F-25: без него сервер отвечает 400 «поле формы»,
        // а не молча входит владельцем. Хелперы шлют его явно.
        body: JSON.stringify({ username: 'owner', password }),
      },
      REMOTE_ENV,
    );

  it('rejects a protected request with no cookie', async () => {
    const res = await app.request('/api/protected');
    expect(res.status).toBe(401);
  });

  it('logs in, accepts the cookie, then rejects it after logout (revocation)', async () => {
    const loginRes = await login(PASSWORD);
    expect(loginRes.status).toBe(200);
    const cookie = cookieFrom(loginRes);
    expect(cookie).toMatch(/^(__Host-)?fd_session=/);

    const ok = await app.request('/api/protected', { headers: { cookie } });
    expect(ok.status).toBe(200);

    const out = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie } });
    expect(out.status).toBe(200);

    const denied = await app.request('/api/protected', { headers: { cookie } });
    expect(denied.status).toBe(401);
  });

  it('rejects a wrong password', async () => {
    const res = await login('wrong');
    expect(res.status).toBe(401);
  });
});

describe('proof-of-work captcha gate', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];

  beforeEach(async () => {
    __resetSpentChallenges();
    delete process.env.FD_REQUIRE_POW; // default = required
    ({ app } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  // `username` по умолчанию, чтобы каждый тест не повторял обязательное с F-25
  // поле; тесты про само поле передают его (или пустоту) явно и перекрывают.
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

  it('issues a challenge without authentication', async () => {
    const res = await app.request('/api/auth/challenge');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { challenge: string; sig: string } };
    expect(body.data.challenge).toMatch(/^[0-9a-f]{32}$/);
    expect(body.data.sig).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a login with no PoW payload', async () => {
    const res = await post({ password: PASSWORD });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('POW_REQUIRED');
  });

  it('refuses a login whose PoW does not meet the difficulty', async () => {
    const c = issueChallenge(20);
    const res = await post({ password: PASSWORD, pow: { ...c, solution: 'nope' } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('POW_INVALID');
  });

  it('accepts a login with a valid PoW', async () => {
    const res = await post({ password: PASSWORD, pow: freshPow() });
    expect(res.status).toBe(200);
  });

  it('refuses to reuse the same solved challenge', async () => {
    const pow = freshPow();
    expect((await post({ password: PASSWORD, pow })).status).toBe(200);
    const replay = await post({ password: PASSWORD, pow });
    expect(replay.status).toBe(400);
  });
});

describe('brute-force lockout', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    ({ app } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  const attempt = (password: string, env: unknown = REMOTE_ENV) =>
    app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // Имя обязательно с F-25: без него сервер отвечает 400 «поле формы»,
        // а не молча входит владельцем. Хелперы шлют его явно.
        body: JSON.stringify({ username: 'owner', password }),
      },
      env as never,
    );

  it('locks the account after the threshold and returns 429 with a retry hint', async () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      expect((await attempt('wrong')).status).toBe(401);
    }
    const locked = await attempt('wrong');
    expect(locked.status).toBe(429);
    const body = (await locked.json()) as { error: { code: string; retryAfterSec: number } };
    expect(body.error.code).toBe('ACCOUNT_LOCKED');
    expect(body.error.retryAfterSec).toBeGreaterThan(0);
  });

  it('the lockout also blocks the CORRECT password (it is not an oracle)', async () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) await attempt('wrong');
    const res = await attempt(PASSWORD);
    expect(res.status).toBe(429);
  });

  it('rotating the source IP does not reset the counter', async () => {
    // The old in-memory limiter was keyed on IP; this one is keyed on the account.
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      await attempt('wrong', { incoming: { socket: { remoteAddress: `198.51.100.${i}` } } });
    }
    const res = await attempt('wrong', {
      incoming: { socket: { remoteAddress: '198.51.100.250' } },
    });
    expect(res.status).toBe(429);
  });
});

describe('TOTP second factor', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;
  let owner: Awaited<ReturnType<typeof makeApp>>['owner'];

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    ({ app, db, owner } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  // `username` по умолчанию, чтобы каждый тест не повторял обязательное с F-25
  // поле; тесты про само поле передают его (или пустоту) явно и перекрывают.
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

  function enrol(): { secret: string; recoveryCodes: string[] } {
    // Per-account since task П4: enrolment targets the owner row, not the
    // install-wide settings keys it used to write.
    const { secret } = beginTotpSetup(db, owner.id);
    const result = enableTotp(db, owner.id, totpCode(secret));
    if (!result.ok) throw new Error('enrolment failed');
    return { secret, recoveryCodes: result.recoveryCodes };
  }

  it('demands a code once enrolled, without leaking whether the password was right', async () => {
    enrol();
    const res = await post({ password: PASSWORD });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('TOTP_REQUIRED');

    // A WRONG password must not reveal that the second factor is the next step.
    const wrong = await post({ password: 'nope' });
    const wrongBody = (await wrong.json()) as { error: { code: string } };
    expect(wrongBody.error.code).toBe('UNAUTHORIZED');
  });

  it('accepts a valid code', async () => {
    const { secret } = enrol();
    const res = await post({ password: PASSWORD, totpCode: totpCode(secret) });
    expect(res.status).toBe(200);
  });

  it('rejects a wrong code even with the right password', async () => {
    enrol();
    const res = await post({ password: PASSWORD, totpCode: '000000' });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('TOTP_INVALID');
  });

  it('accepts a recovery code, and burns it so it cannot be reused', async () => {
    const { recoveryCodes } = enrol();
    const code = recoveryCodes[0]!;
    expect((await post({ password: PASSWORD, recoveryCode: code })).status).toBe(200);
    // Single-use: without this, one leaked code is a permanent 2FA bypass.
    const replay = await post({ password: PASSWORD, recoveryCode: code });
    expect(replay.status).toBe(401);
  });

  it('an unenrolled panel logs in with the password alone', async () => {
    const res = await post({ password: PASSWORD });
    expect(res.status).toBe(200);
  });
});

// A Secure cookie forced on in production made every fresh install unloginable:
// the panel starts on http://IP:PORT, the browser drops the cookie, and login
// redirects back to login forever. The flag now follows the request scheme, and
// x-forwarded-proto is honoured ONLY from a declared trusted proxy.
describe('session cookie Secure flag', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    ({ app } = await makeApp());
    delete process.env.PANEL_INSECURE_COOKIES;
    delete process.env.PANEL_FORCE_SECURE_COOKIES;
    process.env.PANEL_TRUSTED_PROXIES = '127.0.0.1';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    delete process.env.PANEL_TRUSTED_PROXIES;
    vi.restoreAllMocks();
  });

  const setCookieOf = async (headers: Record<string, string> = {}, env: unknown = LOOPBACK_ENV) => {
    const res = await app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ username: 'owner', password: PASSWORD }),
      },
      env as never,
    );
    return res.headers.get('set-cookie') ?? '';
  };

  it('omits Secure on a plain-HTTP request (bare-IP install stays loginable)', async () => {
    process.env.NODE_ENV = 'production';
    expect(await setCookieOf()).not.toMatch(/Secure/i);
  });

  it('sets Secure when a TRUSTED proxy reports HTTPS', async () => {
    expect(await setCookieOf({ 'x-forwarded-proto': 'https' })).toMatch(/Secure/i);
  });

  it('uses the __Host- prefixed cookie once Secure applies', async () => {
    // The prefix is browser-enforced (Secure + Path=/ + no Domain), which is what
    // stops a sibling *.platform_domain site from shadowing the session cookie.
    const cookie = await setCookieOf({ 'x-forwarded-proto': 'https' });
    expect(cookie).toMatch(/^__Host-fd_session=/);
    expect(cookie).not.toMatch(/Domain=/i);
    expect(cookie).toMatch(/Path=\//);
  });

  it('IGNORES x-forwarded-proto from an UNTRUSTED peer', async () => {
    // Otherwise a spoofed header downgrades a correctly configured install, or
    // upgrades a plain-HTTP one into issuing a cookie the browser will not send.
    expect(await setCookieOf({ 'x-forwarded-proto': 'https' }, REMOTE_ENV)).not.toMatch(/Secure/i);
  });

  it('reads only the first hop of a multi-value x-forwarded-proto', async () => {
    expect(await setCookieOf({ 'x-forwarded-proto': 'https, http' })).toMatch(/Secure/i);
    expect(await setCookieOf({ 'x-forwarded-proto': 'http, https' })).not.toMatch(/Secure/i);
  });

  it('PANEL_FORCE_SECURE_COOKIES=1 sets Secure behind a proxy that omits the header', async () => {
    process.env.PANEL_FORCE_SECURE_COOKIES = '1';
    expect(await setCookieOf()).toMatch(/Secure/i);
  });

  it('PANEL_INSECURE_COOKIES=1 wins over everything', async () => {
    process.env.PANEL_INSECURE_COOKIES = '1';
    process.env.PANEL_FORCE_SECURE_COOKIES = '1';
    expect(await setCookieOf({ 'x-forwarded-proto': 'https' })).not.toMatch(/Secure/i);
  });
});

describe('session management', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    ({ app, db } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  const login = () =>
    app.request(
      '/api/auth/login',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'owner', password: PASSWORD }),
      },
      REMOTE_ENV,
    );

  it('lists active sessions and marks the current one', async () => {
    const cookie = cookieFrom(await login());
    await login(); // a second device

    const res = await app.request('/api/auth/sessions', { headers: { cookie } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { sessions: Array<{ id: string; current: boolean; ip: string | null }> };
    };
    expect(body.data.sessions).toHaveLength(2);
    expect(body.data.sessions.filter((s) => s.current)).toHaveLength(1);
    // The ip/userAgent columns existed but nothing ever surfaced them, so an
    // operator could not notice a second live session from an unknown address.
    expect(body.data.sessions[0]!.ip).toBe('203.0.113.9');
  });

  it('revokes another session by id, killing that cookie immediately', async () => {
    const keepCookie = cookieFrom(await login());
    const victimCookie = cookieFrom(await login());

    const list = (await (
      await app.request('/api/auth/sessions', { headers: { cookie: keepCookie } })
    ).json()) as { data: { sessions: Array<{ id: string; current: boolean }> } };
    const victim = list.data.sessions.find((s) => !s.current)!;

    const del = await app.request(`/api/auth/sessions/${victim.id}`, {
      method: 'DELETE',
      headers: { cookie: keepCookie },
    });
    expect(del.status).toBe(200);

    expect(
      (await app.request('/api/protected', { headers: { cookie: victimCookie } })).status,
    ).toBe(401);
    expect((await app.request('/api/protected', { headers: { cookie: keepCookie } })).status).toBe(
      200,
    );
  });

  it('refuses to revoke the caller’s own session (that is what logout is for)', async () => {
    const cookie = cookieFrom(await login());
    const list = (await (
      await app.request('/api/auth/sessions', { headers: { cookie } })
    ).json()) as { data: { sessions: Array<{ id: string; current: boolean }> } };
    const own = list.data.sessions.find((s) => s.current)!;

    const res = await app.request(`/api/auth/sessions/${own.id}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(400);
  });

  it('404s on an unknown session id', async () => {
    const cookie = cookieFrom(await login());
    const res = await app.request('/api/auth/sessions/does-not-exist', {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(res.status).toBe(404);
  });

  it('keeps a session alive while it is being used', async () => {
    const token = cookieFrom(await login()).split('=')[1]!;
    // Each validate refreshes lastSeenAt, so an actively used session never
    // trips the idle timeout no matter how long the browser stays open.
    let at = Date.now();
    for (let i = 0; i < 5; i++) {
      at += SESSION_IDLE_MS - 60_000;
      expect(validateSession(db, token, at)).not.toBeNull();
    }
  });

  it('expires an IDLE session well before the absolute TTL', async () => {
    const token = cookieFrom(await login()).split('=')[1]!;
    // No intermediate validate: nothing refreshes lastSeenAt, which is exactly
    // the "laptop left open on a shared machine" case. The 24h absolute cap has
    // not been reached, but 2h of inactivity has (AUDIT Zone A MED).
    const idle = Date.now() + SESSION_IDLE_MS + 60_000;
    expect(idle).toBeLessThan(Date.now() + 24 * 60 * 60 * 1000);
    expect(validateSession(db, token, idle)).toBeNull();
  });

  it('an idle-expired cookie is rejected by the middleware, not just the service', async () => {
    const cookie = cookieFrom(await login());
    // Force the row to look stale by rewinding lastSeenAt past the idle window.
    const stale = new Date(Date.now() - SESSION_IDLE_MS - 60_000).toISOString();
    db.update(sessions).set({ lastSeenAt: stale }).run();
    expect((await app.request('/api/protected', { headers: { cookie } })).status).toBe(401);
  });
});

// ── Task П4: several accounts on one panel ───────────────────────────────────
describe('login with named accounts', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    ({ app, db } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  // `username` по умолчанию, чтобы каждый тест не повторял обязательное с F-25
  // поле; тесты про само поле передают его (или пустоту) явно и перекрывают.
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

  // ── F-25 (2026-08-30): пустое имя больше НЕ означает `owner` ───────────────
  //
  // Раньше именно этот блок утверждал обратное («an EMPTY username still logs
  // the owner in»). Решение владельца: имя обязательно всегда — незаполненная
  // форма не должна молча входить в самый привилегированный аккаунт панели.

  it('an EMPTY username is a FORM refusal, not a login as the owner', async () => {
    const res = await post({ username: '', password: PASSWORD });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('VALIDATION_ERROR');
    // Правильный пароль владельца — и всё равно ни сессии, ни куки.
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(db.select().from(schema.sessions).all()).toHaveLength(0);
    // И подсказка, что набирать: `owner` — публичная константа, она напечатана
    // в справке CLI и в доках, гадать человеку не о чем.
    expect(body.error.message).toContain('owner');
  });

  it('a MISSING field, an empty one and whitespace get the byte-identical answer', async () => {
    const missing = await post({ password: PASSWORD, username: undefined });
    const empty = await post({ username: '', password: PASSWORD });
    const spaces = await post({ username: '   ', password: PASSWORD });
    expect(missing.status).toBe(400);
    const first = await missing.json();
    expect(await empty.json()).toEqual(first);
    expect(await spaces.json()).toEqual(first);
    expect(empty.status).toBe(400);
    expect(spaces.status).toBe(400);
  });

  it('the empty-field refusal is NOT an oracle: it does not depend on the password', async () => {
    // Инвариант 13 живёт уровнем ниже — про существование аккаунта отвечает
    // единый rejectCredentials. Здесь проверяется, что новая ошибка про ПУСТОЕ
    // поле не стала второй половиной оракула: ответ одинаков и с правильным
    // паролем владельца, и с заведомо неверным.
    const right = await post({ username: '', password: PASSWORD });
    const wrong = await post({ username: '', password: 'definitely-not-it' });
    expect(right.status).toBe(wrong.status);
    expect(await right.json()).toEqual(await wrong.json());
  });

  it('an empty username never keys the lockout counter on the empty string', async () => {
    // Иначе все пустые сабмиты со всех источников слились бы в один счётчик,
    // который никому не принадлежит — и который любой мог бы держать закрытым.
    for (let i = 0; i < LOCKOUT_THRESHOLD + 2; i++) {
      await post({ username: '', password: 'wrong' });
    }
    const accounts = db
      .select()
      .from(schema.loginAttempts)
      .all()
      .map((a) => a.account);
    expect(accounts).not.toContain('');
    expect(accounts).toHaveLength(0);
    // И владелец после этого спокойно входит: чужие пустые сабмиты его не
    // заперли.
    expect((await post({ username: 'owner', password: PASSWORD })).status).toBe(200);
  });

  it('an explicit `owner`, in any case, is the same account', async () => {
    expect((await post({ password: PASSWORD, username: 'owner' })).status).toBe(200);
    expect((await post({ password: PASSWORD, username: 'OWNER' })).status).toBe(200);
  });

  it('a second account logs in with its own password and gets its own role', async () => {
    await createUser(db, { username: 'ivan', role: 'operator', password: 'ivan-passphrase-1234' });
    const res = await post({ username: 'ivan', password: 'ivan-passphrase-1234' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { user: { role: string; permissions: string[] } } };
    expect(body.data.user.role).toBe('operator');
    expect(body.data.user.permissions).toEqual(['view', 'deploy']);
  });

  it("the owner's password does NOT open another account", async () => {
    await createUser(db, { username: 'ivan', role: 'operator', password: 'ivan-passphrase-1234' });
    expect((await post({ username: 'ivan', password: PASSWORD })).status).toBe(401);
  });

  it('an unknown account fails exactly like a wrong password — no enumeration', async () => {
    const unknown = await post({ username: 'nosuchuser', password: PASSWORD });
    const wrongPw = await post({ password: 'definitely-not-it' });
    expect(unknown.status).toBe(wrongPw.status);
    expect(await unknown.json()).toEqual(await wrongPw.json());
  });

  it('a DISABLED account fails exactly like a wrong password', async () => {
    const { user } = await createUser(db, {
      username: 'ivan',
      role: 'admin',
      password: 'ivan-passphrase-1234',
    });
    updateUser(db, user.id, { disabled: true });

    const disabled = await post({ username: 'ivan', password: 'ivan-passphrase-1234' });
    const wrongPw = await post({ username: 'ivan', password: 'nope' });
    expect(disabled.status).toBe(401);
    expect(await disabled.json()).toEqual(await wrongPw.json());
  });

  it('the lockout is per account: locking `ivan` does not lock the owner', async () => {
    await createUser(db, { username: 'ivan', role: 'operator', password: 'ivan-passphrase-1234' });
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      await post({ username: 'ivan', password: 'wrong' });
    }
    expect((await post({ username: 'ivan', password: 'ivan-passphrase-1234' })).status).toBe(429);
    // The owner is untouched — otherwise any anonymous client could hold the
    // whole panel shut by hammering one made-up name.
    expect((await post({ password: PASSWORD })).status).toBe(200);
  });

  it('case does not split the lockout counter', async () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      await post({ username: i % 2 ? 'OWNER' : 'owner', password: 'wrong' });
    }
    expect((await post({ username: 'Owner', password: PASSWORD })).status).toBe(429);
  });

  it('writes auth.login and auth.login_failed into the audit trail, never the password', async () => {
    await post({ password: PASSWORD });
    await post({ password: 'wrong-one' });

    const events = listAudit(db).map((e) => e.event);
    expect(events).toContain('auth.login');
    expect(events).toContain('auth.login_failed');
    expect(JSON.stringify(listAudit(db))).not.toContain('wrong-one');
    expect(JSON.stringify(listAudit(db))).not.toContain(PASSWORD);
  });

  it('records lastLoginAt so the accounts page can show a stale account', async () => {
    await post({ password: PASSWORD });
    expect(db.select().from(schema.users).all()[0]!.lastLoginAt).toBeTruthy();
  });
});

describe('second-factor lockout at the login route', () => {
  let app: Awaited<ReturnType<typeof makeApp>>['app'];
  let db: DbClient;
  let owner: Awaited<ReturnType<typeof makeApp>>['owner'];

  beforeEach(async () => {
    process.env.FD_REQUIRE_POW = '0';
    ({ app, db, owner } = await makeApp());
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.FD_REQUIRE_POW;
    vi.restoreAllMocks();
  });

  // `username` по умолчанию, чтобы каждый тест не повторял обязательное с F-25
  // поле; тесты про само поле передают его (или пустоту) явно и перекрывают.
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

  it('five wrong codes shut the factor with 429 TOTP_LOCKED, below the account lockout', async () => {
    const { secret } = beginTotpSetup(db, owner.id);
    enableTotp(db, owner.id, totpCode(secret));

    // TOTP_FAIL_THRESHOLD (5) is deliberately lower than LOCKOUT_THRESHOLD (10):
    // a 6-digit code with a 30-second window deserves a tighter cap than a
    // passphrase does.
    for (let i = 0; i < 4; i++) {
      expect((await post({ password: PASSWORD, totpCode: '000000' })).status).toBe(401);
    }
    const locked = await post({ password: PASSWORD, totpCode: '000000' });
    expect(locked.status).toBe(429);
    const body = (await locked.json()) as { error: { code: string; retryAfterSec: number } };
    expect(body.error.code).toBe('TOTP_LOCKED');
    expect(body.error.retryAfterSec).toBeGreaterThan(0);

    // And a CORRECT code is refused while locked — the lock is not an oracle.
    expect((await post({ password: PASSWORD, totpCode: totpCode(secret) })).status).toBe(429);
  });
});
