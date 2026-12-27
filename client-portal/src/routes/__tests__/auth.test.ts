import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import * as schema from '../../db/schema.js';
import type { DbClient } from '../../db/client.js';
import { createAuthRouter } from '../auth.js';
import { createSessionAuthMiddleware } from '../../middleware/session-auth.js';
import { encrypt, hashPassword } from '../../lib/crypto.js';
import { sessionCookieName } from '../../lib/session-cookie.js';
import {
  clearConsumedChallenges,
  issueChallenge,
  solveChallenge,
  type PowChallenge,
} from '../../lib/pow-captcha.js';
import { generateTotpSecret, totpCode } from '../../lib/totp.js';
import { createSession } from '../../services/session-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../db/migrations');
const SESSION_SECRET = 's'.repeat(32);
const ENCRYPTION_KEY = 'k'.repeat(32);
const PASSWORD = 'correct horse battery staple';

// The production difficulty (18 bits) would mean ~260k sha256 calls per login in
// every test in this file. `configuredDifficulty()` clamps the knob UP to 18
// whenever NODE_ENV is production, so this can only ever make tests cheaper.
process.env.PORTAL_POW_DIFFICULTY = '6';

// The auth router derives its PoW key from the session secret — mirrored here so
// tests can mint challenges directly instead of going through /challenge for
// every case.
const POW_KEY = createHash('sha256').update(`${SESSION_SECRET}:pow-captcha`).digest('hex');

function makeApp() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });

  const app = new Hono<{ Variables: { db: DbClient; clientId: string; sessionId: string } }>();
  app.use('/*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Mounted exactly as production does (src/app.ts), so PUBLIC_API_PATHS' exact
  // matches line up and /api/auth/password really is behind the gate here too.
  app.use('/api/*', createSessionAuthMiddleware());
  app.route('/api/auth', createAuthRouter(SESSION_SECRET, ENCRYPTION_KEY));
  return { app, db };
}

async function seedClient(
  db: DbClient,
  overrides: Partial<typeof schema.portalClients.$inferInsert> = {},
): Promise<void> {
  db.insert(schema.portalClients)
    .values({
      id: 'client1',
      email: 'client@example.com',
      passwordHash: await hashPassword(PASSWORD),
      mustChangePassword: false,
      frostdeployBaseUrl: 'http://localhost:9000',
      frostdeployProjectId: 'proj1',
      frostdeployApiKeyEncrypted: 'unused',
      githubPatEncrypted: 'unused',
      repoOwner: 'acme',
      repoName: 'demo',
      branch: 'main',
      siteUrl: 'https://demo.example.com',
      ...overrides,
    })
    .run();
}

/** A freshly minted, solved PoW solution. */
function solvedPow(): PowChallenge & { nonce: string } {
  const challenge = issueChallenge(POW_KEY);
  return { ...challenge, nonce: solveChallenge(challenge.challenge, challenge.difficulty) };
}

function cookieFrom(res: Response): string {
  return (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

describe('auth router', () => {
  let app: ReturnType<typeof makeApp>['app'];
  let db: DbClient;

  beforeEach(async () => {
    clearConsumedChallenges();
    ({ app, db } = makeApp());
    await seedClient(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const login = (
    body: Record<string, unknown>,
    pow: (PowChallenge & { nonce: string }) | undefined = solvedPow(),
  ) =>
    app.request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...(pow ? { pow } : {}), ...body }),
    });

  const goodLogin = () => login({ email: 'client@example.com', password: PASSWORD });

  function cookieFor(clientId: string): string {
    const { token } = createSession(db, clientId);
    return `${sessionCookieName()}=${token}`;
  }

  describe('GET /challenge', () => {
    it('issues a signed, expiring challenge', async () => {
      const res = await app.request('/api/auth/challenge');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: PowChallenge };
      expect(body.data.challenge).toMatch(/^[0-9a-f]{32}$/);
      expect(body.data.difficulty).toBeGreaterThan(0);
      expect(body.data.sig).toBeTruthy();
      expect(body.data.expiresAt).toBeGreaterThan(Date.now());
    });
  });

  describe('POST /login', () => {
    it('valid login returns 200, sets the __Host- session cookie and creates a row', async () => {
      const res = await goodLogin();
      expect(res.status).toBe(200);

      const setCookie = res.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('__Host-portal_session=');
      expect(setCookie).toContain('Secure');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('Path=/');
      // A `__Host-` cookie carrying Domain is rejected by the browser outright,
      // which would silently break login — assert we never emit one.
      expect(setCookie).not.toContain('Domain=');

      const sessions = db.select().from(schema.portalSessions).all();
      expect(sessions).toHaveLength(1);
      // Only the sha256 of the token is stored: a dump of portal.db must not
      // yield a usable session.
      const token = setCookie.split(';')[0]!.split('=')[1]!;
      expect(sessions[0]!.id).toBe(createHash('sha256').update(token).digest('hex'));
      expect(sessions[0]!.id).not.toBe(token);
    });

    it('reports mustChangePassword so the SPA can force the change flow', async () => {
      db.delete(schema.portalClients).run();
      await seedClient(db, { mustChangePassword: true });

      const body = (await (await goodLogin()).json()) as {
        data: { mustChangePassword: boolean };
      };
      expect(body.data.mustChangePassword).toBe(true);
    });

    it('rejects a wrong password with a generic 401 and records the attempt', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const res = await login({ email: 'client@example.com', password: 'wrong password' });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe('UNAUTHORIZED');
      expect(body.error.message).toBe('Неверный email или пароль');

      const attempts = db.select().from(schema.portalLoginAttempts).all();
      expect(attempts).toHaveLength(1);
      expect(attempts[0]!.ok).toBe(false);
      expect(attempts[0]!.email).toBe('client@example.com');
    });

    it('rejects an unknown email with the SAME message as a wrong password', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const unknown = await login({ email: 'nobody@example.com', password: PASSWORD });
      const wrong = await login({ email: 'client@example.com', password: 'nope nope nope' });
      expect(unknown.status).toBe(401);
      const a = (await unknown.json()) as { error: { code: string; message: string } };
      const b = (await wrong.json()) as { error: { code: string; message: string } };
      expect(a.error).toEqual(b.error);
    });

    it('logs one structured warning per failure, including the IP', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await login({ email: 'client@example.com', password: 'wrong password' });

      expect(warn).toHaveBeenCalledTimes(1);
      const line = JSON.parse(warn.mock.calls[0]![0] as string) as Record<string, unknown>;
      expect(line['event']).toBe('portal.login.failed');
      expect(line['email']).toBe('client@example.com');
      expect(line['reason']).toBe('bad-password');
      expect(line).toHaveProperty('ip');
    });

    it('locks the account after 5 failures and answers 429 ACCOUNT_LOCKED with retryAfterSec', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (let i = 0; i < 5; i++) {
        await login({ email: 'client@example.com', password: `wrong ${i}` });
      }

      // Even the CORRECT password is refused while locked — the lockout follows
      // the account, so it cannot be shaken off by rotating IPs, and it survives
      // a restart because it lives in the database.
      const res = await goodLogin();
      expect(res.status).toBe(429);
      const body = (await res.json()) as {
        error: { code: string; retryAfterSec: number; message: string };
      };
      expect(body.error.code).toBe('ACCOUNT_LOCKED');
      expect(body.error.retryAfterSec).toBeGreaterThan(0);
      expect(res.headers.get('Retry-After')).toBe(String(body.error.retryAfterSec));
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    });

    it('a successful login resets the failure streak', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      for (let i = 0; i < 4; i++) {
        await login({ email: 'client@example.com', password: `wrong ${i}` });
      }
      expect((await goodLogin()).status).toBe(200);

      for (let i = 0; i < 4; i++) {
        await login({ email: 'client@example.com', password: `wrong again ${i}` });
      }
      // Would be the 8th failure without the reset, i.e. locked.
      expect((await goodLogin()).status).toBe(200);
    });

    it('rejects a login with no proof of work at all, without creating a session', async () => {
      const res = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'client@example.com', password: PASSWORD }),
      });
      // No `pow` fails the zod schema first — still a 400, still no session,
      // which is the property that matters.
      expect(res.status).toBe(400);
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    });

    it('rejects an unsolved nonce with 400 POW_INVALID', async () => {
      // 24 bits, not the test default of 6: at 6 bits an arbitrary "wrong" nonce
      // solves the puzzle by accident once every 64 runs, which is a flaky test,
      // not a passing one.
      const challenge = issueChallenge(POW_KEY, { difficulty: 24 });
      const res = await login(
        { email: 'client@example.com', password: PASSWORD },
        { ...challenge, nonce: 'definitely-not-a-solution' },
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('POW_INVALID');
    });

    it('rejects a tampered difficulty (the signature covers it)', async () => {
      const challenge = issueChallenge(POW_KEY, { difficulty: 6 });
      const res = await login(
        { email: 'client@example.com', password: PASSWORD },
        { ...challenge, difficulty: 1, nonce: solveChallenge(challenge.challenge, 1) },
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('POW_INVALID');
    });

    it('refuses to reuse a challenge that already logged someone in', async () => {
      const pow = solvedPow();
      expect((await login({ email: 'client@example.com', password: PASSWORD }, pow)).status).toBe(
        200,
      );
      const replay = await login({ email: 'client@example.com', password: PASSWORD }, pow);
      expect(replay.status).toBe(400);
      const body = (await replay.json()) as { error: { code: string } };
      expect(body.error.code).toBe('POW_INVALID');
    });

    it('does not count a bad proof of work towards the account lockout', async () => {
      const bad = () =>
        login(
          { email: 'client@example.com', password: PASSWORD },
          { ...issueChallenge(POW_KEY, { difficulty: 24 }), nonce: 'nope' },
        );
      for (let i = 0; i < 8; i++) await bad();

      expect(db.select().from(schema.portalLoginAttempts).all()).toHaveLength(0);
      expect((await goodLogin()).status).toBe(200);
    });
  });

  describe('POST /login with TOTP enabled', () => {
    const SECRET = generateTotpSecret();

    beforeEach(async () => {
      db.delete(schema.portalClients).run();
      await seedClient(db, {
        totpEnabled: true,
        totpSecret: encrypt(SECRET, ENCRYPTION_KEY),
      });
    });

    it('asks for a code (TOTP_REQUIRED, no session) when the password is right but no code was sent', async () => {
      const res = await goodLogin();
      expect(res.status).toBe(401);
      const body = (await res.json()) as { mfaRequired: boolean; error: { code: string } };
      expect(body.mfaRequired).toBe(true);
      expect(body.error.code).toBe('TOTP_REQUIRED');
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    });

    it('rejects a wrong code as a failed attempt', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const res = await login({
        email: 'client@example.com',
        password: PASSWORD,
        totpCode: '000000',
      });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('TOTP_INVALID');
      expect(db.select().from(schema.portalLoginAttempts).all()).toHaveLength(1);
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    });

    it('accepts a live code and creates the session', async () => {
      const res = await login({
        email: 'client@example.com',
        password: PASSWORD,
        totpCode: totpCode(SECRET),
      });
      expect(res.status).toBe(200);
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(1);
    });
  });

  describe('POST /logout', () => {
    it('deletes the session row, not just the cookie', async () => {
      const cookie = cookieFrom(await goodLogin());
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(1);

      const res = await app.request('/api/auth/logout', { method: 'POST', headers: { cookie } });
      expect(res.status).toBe(200);
      expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);

      // And the copied cookie is now worthless everywhere.
      const check = await app.request('/api/auth/check', { headers: { cookie } });
      const body = (await check.json()) as { data: { authenticated: boolean } };
      expect(body.data.authenticated).toBe(false);
    });
  });

  describe('GET /check', () => {
    it('reports not authenticated without a cookie', async () => {
      const res = await app.request('/api/auth/check');
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { authenticated: boolean } };
      expect(body.data.authenticated).toBe(false);
    });

    it('reports authenticated with the cookie from login', async () => {
      const cookie = cookieFrom(await goodLogin());
      const res = await app.request('/api/auth/check', { headers: { cookie } });
      const body = (await res.json()) as {
        data: { authenticated: boolean; mustChangePassword: boolean };
      };
      expect(body.data.authenticated).toBe(true);
      expect(body.data.mustChangePassword).toBe(false);
    });

    it('reports not authenticated when the client was deleted under a live session', async () => {
      const cookie = cookieFrom(await goodLogin());
      db.delete(schema.portalClients).run();

      const res = await app.request('/api/auth/check', { headers: { cookie } });
      const body = (await res.json()) as { data: { authenticated: boolean } };
      expect(body.data.authenticated).toBe(false);
    });
  });

  describe('POST /password', () => {
    const change = (cookie: string, body: unknown) =>
      app.request('/api/auth/password', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    it('requires a session', async () => {
      const res = await app.request('/api/auth/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ currentPassword: PASSWORD, newPassword: 'a-brand-new-secret-42' }),
      });
      expect(res.status).toBe(401);
    });

    it('changes the password, clears mustChangePassword and keeps this session alive', async () => {
      db.delete(schema.portalClients).run();
      await seedClient(db, { mustChangePassword: true });
      const cookie = cookieFor('client1');
      const otherSession = createSession(db, 'client1');

      const res = await change(cookie, {
        currentPassword: PASSWORD,
        newPassword: 'a-brand-new-secret-42',
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { changed: boolean; revokedSessions: number } };
      expect(body.data.changed).toBe(true);
      expect(body.data.revokedSessions).toBe(1);

      const stored = db.select().from(schema.portalClients).all()[0]!;
      expect(stored.mustChangePassword).toBe(false);

      // Own session still works…
      const check = await app.request('/api/auth/check', { headers: { cookie } });
      expect(
        ((await check.json()) as { data: { authenticated: boolean } }).data.authenticated,
      ).toBe(true);
      // …the other device is gone.
      const otherCheck = await app.request('/api/auth/check', {
        headers: { cookie: `${sessionCookieName()}=${otherSession.token}` },
      });
      expect(
        ((await otherCheck.json()) as { data: { authenticated: boolean } }).data.authenticated,
      ).toBe(false);

      // And the new password is the one that logs in.
      clearConsumedChallenges();
      expect(
        (await login({ email: 'client@example.com', password: 'a-brand-new-secret-42' })).status,
      ).toBe(200);
    });

    it('rejects a wrong current password', async () => {
      const res = await change(cookieFor('client1'), {
        currentPassword: 'not the password',
        newPassword: 'a-brand-new-secret-42',
      });
      expect(res.status).toBe(401);
    });

    it('rejects a new password that violates the policy', async () => {
      const res = await change(cookieFor('client1'), {
        currentPassword: PASSWORD,
        newPassword: 'short',
      });
      expect(res.status).toBe(400);
    });
  });

  describe('TOTP self-service', () => {
    it('setup → enable → login demands a code; disable needs the password', async () => {
      const cookie = cookieFor('client1');

      const setup = await app.request('/api/auth/totp/setup', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      expect(setup.status).toBe(200);
      const { data } = (await setup.json()) as { data: { secret: string; otpauthUri: string } };
      expect(data.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(data.otpauthUri).toContain('otpauth://totp/');

      // Stored encrypted, and NOT active until a live code is proven.
      const afterSetup = db.select().from(schema.portalClients).all()[0]!;
      expect(afterSetup.totpEnabled).toBe(false);
      expect(afterSetup.totpSecret).not.toContain(data.secret);

      const wrong = await app.request('/api/auth/totp/enable', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ code: '000000', password: PASSWORD }),
      });
      expect(wrong.status).toBe(400);
      expect(db.select().from(schema.portalClients).all()[0]!.totpEnabled).toBe(false);

      const enable = await app.request('/api/auth/totp/enable', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ code: totpCode(data.secret), password: PASSWORD }),
      });
      expect(enable.status).toBe(200);
      expect(db.select().from(schema.portalClients).all()[0]!.totpEnabled).toBe(true);

      // Enrolment is not a login assertion: the same still-visible code may be
      // used once to log in, but a second login cannot replay it.
      clearConsumedChallenges();
      const firstWithCode = await login({
        email: 'client@example.com',
        password: PASSWORD,
        totpCode: totpCode(data.secret),
      });
      expect(firstWithCode.status).toBe(200);
      clearConsumedChallenges();
      const replay = await login({
        email: 'client@example.com',
        password: PASSWORD,
        totpCode: totpCode(data.secret),
      });
      expect(replay.status).toBe(401);

      // Login now demands the second factor.
      const bare = await goodLogin();
      expect(((await bare.json()) as { error: { code: string } }).error.code).toBe('TOTP_REQUIRED');

      // Disabling requires the password, not just the cookie.
      const noPassword = await app.request('/api/auth/totp/disable', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      expect(noPassword.status).toBe(401);
      expect(db.select().from(schema.portalClients).all()[0]!.totpEnabled).toBe(true);

      const disable = await app.request('/api/auth/totp/disable', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: PASSWORD }),
      });
      expect(disable.status).toBe(200);
      const disabled = db.select().from(schema.portalClients).all()[0]!;
      expect(disabled.totpEnabled).toBe(false);
      expect(disabled.totpSecret).toBeNull();
    });

    it('requires a session for every TOTP route', async () => {
      const paths = ['/api/auth/totp/setup', '/api/auth/totp/enable', '/api/auth/totp/disable'];
      for (const path of paths) {
        const res = await app.request(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: '123456', password: PASSWORD }),
        });
        expect(res.status, path).toBe(401);
      }
    });
  });
});
