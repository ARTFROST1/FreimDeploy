import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { and, eq, isNull, lt, or } from 'drizzle-orm';
import { z } from 'zod/v3';
import { zValidator } from '../lib/validator.js';
import type { DbClient } from '../db/client.js';
import { portalClients } from '../db/schema.js';
import { getClientByEmail, getClientById } from '../services/client-service.js';
import {
  DUMMY_PASSWORD_HASH,
  decrypt,
  encrypt,
  hashPassword,
  verifyPassword,
} from '../lib/crypto.js';
import {
  ABSOLUTE_TTL_MS,
  createSession,
  revokeAllForClient,
  revokeSession,
  validateSession,
} from '../services/session-service.js';
import {
  getLockoutState,
  logFailedAttempt,
  recordAttempt,
  reserveLoginAttempt,
} from '../services/login-attempt-service.js';
import {
  assertPasswordAcceptable,
  WeakPasswordError,
  passwordField,
} from '../lib/password-policy.js';
import { generateTotpSecret, matchingTotpCounter, otpauthUri } from '../lib/totp.js';
import { issueChallenge, verifySolution } from '../lib/pow-captcha.js';
import { resolveClientIp } from '../middleware/rate-limit.js';
import { clearSessionCookie, readSessionToken, setSessionCookie } from '../lib/session-cookie.js';

type Env = { Variables: { db: DbClient; clientId: string; sessionId: string } };

/**
 * One generic message for every credential failure — unknown email, wrong
 * password, wrong TOTP code. Together with the dummy-hash timing fix in
 * `/login` this is what stops the login form from being a user-enumeration
 * oracle.
 */
const GENERIC_LOGIN_ERROR = 'Неверный email или пароль';

/**
 * Обязательная строка с русскими текстами (CMS-F28).
 *
 * Без явных сообщений zod подставляет свои английские: пропущенное поле даёт
 * `Required`, пустая строка — `String must contain at least 1 character(s)`.
 * Оба текста доходят до КЛИЕНТА как есть (`formatZodError` в lib/validator
 * переводит только ПОДПИСЬ поля, а не сообщение), и на живом прогоне 0.3.2
 * форма смены пароля показывала «Текущий пароль»: Required.
 *
 * `passwordField` (lib/password-policy) — тот же приём и образец стиля:
 * текст задаётся у каждого правила, а не оставляется на усмотрение zod.
 */
const requiredText = (max: number) =>
  z
    .string({ required_error: 'обязательное поле', invalid_type_error: 'обязательное поле' })
    .min(1, 'обязательное поле')
    .max(max, `не длиннее ${max} символов`);

const powSchema = z.object({
  challenge: z.string(),
  difficulty: z.number(),
  expiresAt: z.number(),
  sig: z.string(),
  nonce: z.string(),
});

const loginSchema = z.object({
  email: z
    .string({ required_error: 'обязательное поле', invalid_type_error: 'обязательное поле' })
    .email('неверный адрес почты'),
  // NOT `passwordField`: the policy applies when a password is CHOSEN, never
  // when one is offered. Validating it here would reject (with a descriptive
  // message!) exactly the legacy passwords that predate the policy, and would
  // tell an attacker which of their guesses were even plausible.
  password: requiredText(1024),
  /** Present only on the second attempt, after a `TOTP_REQUIRED` response. */
  totpCode: requiredText(16).optional(),
  pow: powSchema,
});

const changePasswordSchema = z.object({
  currentPassword: requiredText(1024),
  newPassword: passwordField,
});

const totpSetupSchema = z.object({ password: requiredText(1024) });
const totpEnableSchema = z.object({ code: requiredText(16), password: requiredText(1024) });
const totpDisableSchema = z.object({ password: requiredText(1024) });

/**
 * The client IP for the failed-login log and the PoW/lockout bookkeeping.
 * Reuses `resolveClientIp` from the rate limiter rather than re-deriving the
 * trust model (only believe `X-Forwarded-For` when the TCP peer is our own
 * loopback proxy) — two IP resolvers that disagree is how a limiter gets
 * bypassed.
 */
function clientIp(c: {
  env: unknown;
  req: { header: (name: string) => string | undefined };
}): string {
  const socketIp =
    (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
      ?.remoteAddress ?? '';
  return resolveClientIp(socketIp, c.req.header('x-forwarded-for') ?? null) || 'unknown';
}

/**
 * A separate key for the PoW challenge HMAC, derived from the session secret
 * rather than being it: the two are used by different verifiers for different
 * lifetimes, and a captcha signature must never be interchangeable with
 * anything that authenticates.
 */
function powSecret(sessionSecret: string): string {
  return createHash('sha256').update(`${sessionSecret}:pow-captcha`).digest('hex');
}

export function createAuthRouter(sessionSecret: string, encryptionKey: string) {
  const app = new Hono<Env>();
  const powKey = powSecret(sessionSecret);

  /**
   * GET /challenge — hands out a proof-of-work puzzle the login form must
   * solve. Stateless: `sig` is an HMAC over the challenge, so the server does
   * not have to remember outstanding challenges (only SPENT ones, see
   * lib/pow-captcha.ts).
   */
  app.get('/challenge', (c) => {
    return c.json({ success: true, data: issueChallenge(powKey) });
  });

  app.post('/login', zValidator('json', loginSchema), async (c) => {
    const { email, password, totpCode, pow } = c.req.valid('json');
    const db = c.get('db');
    const ip = clientIp(c);

    // ── 1. Proof of work ────────────────────────────────────────────────────
    // First, because it is the cheapest thing to check and the only thing that
    // makes a distributed guessing campaign cost the attacker anything. A bad
    // puzzle is NOT recorded as a failed login attempt: it says nothing about
    // the credentials, and letting it feed the lockout would hand an attacker a
    // free way to lock any account they know the email of.
    const verdict = verifySolution(powKey, pow);
    if (!verdict.ok) {
      return c.json(
        {
          success: false,
          error: {
            code: 'POW_INVALID',
            message: 'Проверка не пройдена — обновите страницу и попробуйте снова',
          },
        },
        400,
      );
    }

    // ── 2. Persistent per-account lockout ───────────────────────────────────
    // Before any hashing: this is also the cheap DoS guard for the 16 MB scrypt
    // derivation below.
    const locked = reserveLoginAttempt(db, { email, ip });
    if (locked.locked) {
      c.header('Retry-After', String(locked.retryAfterSec));
      return c.json(
        {
          success: false,
          error: {
            code: 'ACCOUNT_LOCKED',
            message: 'Слишком много неудачных попыток. Повторите попытку позже.',
            retryAfterSec: locked.retryAfterSec,
          },
        },
        429,
      );
    }

    // ── 3. Password, in constant-ish time ───────────────────────────────────
    // `verifyPassword` runs unconditionally, against a fixed dummy hash when
    // the email is unknown. The old `!client || !verifyPassword(...)` short
    // circuit answered in ~1 ms for an unknown email and ~60 ms for a known
    // one — a working enumeration oracle over a public login form (audit:
    // «Timing-энумерация пользователей»).
    const client = getClientByEmail(db, email);
    const passwordOk = await verifyPassword(password, client?.passwordHash ?? DUMMY_PASSWORD_HASH);

    if (!client || !passwordOk) {
      const after = getLockoutState(db, email);
      logFailedAttempt({
        email,
        ip,
        reason: client ? 'bad-password' : 'unknown-email',
        failures: after.failures,
        lockedForSec: after.retryAfterSec,
      });
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: GENERIC_LOGIN_ERROR } },
        401,
      );
    }

    // ── 4. TOTP, when the client turned it on ───────────────────────────────
    // After the password and BEFORE the session exists: a code alone must never
    // create a session, and a valid password alone must not either.
    if (client.totpEnabled && client.totpSecret) {
      if (!totpCode) {
        // The password was correct and no second-factor guess was made. Undo
        // the pessimistic reservation so merely opening the TOTP field cannot
        // lock the account.
        recordAttempt(db, { email, ip, ok: true });
        // Not a failed attempt — the password was right, the form simply has to
        // ask for the second factor now.
        return c.json(
          {
            success: false,
            mfaRequired: true,
            error: {
              code: 'TOTP_REQUIRED',
              message: 'Введите код из приложения-аутентификатора',
            },
          },
          401,
        );
      }

      let matchedCounter: number | null = null;
      try {
        matchedCounter = matchingTotpCounter(decrypt(client.totpSecret, encryptionKey), totpCode);
      } catch (err) {
        // A secret that no longer decrypts (rotated PORTAL_ENCRYPTION_KEY,
        // corrupted row) must not 500 the login route — it is a failed second
        // factor, and the operator gets a log line.
        console.error('TOTP secret could not be read for client', client.id, err);
        matchedCounter = null;
      }

      if (matchedCounter !== null) {
        const consumed = db
          .update(portalClients)
          .set({ totpLastCounter: matchedCounter })
          .where(
            and(
              eq(portalClients.id, client.id),
              or(
                isNull(portalClients.totpLastCounter),
                lt(portalClients.totpLastCounter, matchedCounter),
              ),
            ),
          )
          .run();
        if (consumed.changes !== 1) matchedCounter = null;
      }

      if (matchedCounter === null) {
        const after = getLockoutState(db, email);
        logFailedAttempt({
          email,
          ip,
          reason: 'bad-totp',
          failures: after.failures,
          lockedForSec: after.retryAfterSec,
        });
        return c.json(
          {
            success: false,
            mfaRequired: true,
            error: { code: 'TOTP_INVALID', message: 'Неверный код подтверждения' },
          },
          401,
        );
      }
    }

    // ── 5. Session ──────────────────────────────────────────────────────────
    recordAttempt(db, { email, ip, ok: true });
    const session = createSession(db, client.id, {
      ip,
      userAgent: c.req.header('user-agent') ?? '',
    });
    setSessionCookie(c, session.token, ABSOLUTE_TTL_MS);

    return c.json({
      success: true,
      data: {
        authenticated: true,
        // Drives the SPA straight into the change-password screen — every
        // /api/content/* call would 403 until it is done (password-gate.ts).
        mustChangePassword: client.mustChangePassword,
      },
    });
  });

  app.post('/logout', (c) => {
    // Deletes the row, not just the cookie. The old implementation dropped the
    // cookie only, so a copy of it kept working for the rest of its 24h
    // (audit H-9).
    const token = readSessionToken(c);
    if (token) revokeSession(c.get('db'), token);
    clearSessionCookie(c);
    return c.json({ success: true, data: { loggedOut: true } });
  });

  app.get('/check', (c) => {
    const db = c.get('db');
    const token = readSessionToken(c);
    const session = token ? validateSession(db, token) : null;
    // A live session row is still not enough: the client may have been deleted
    // by the owner while the session was open — without this lookup the SPA
    // mounts the editor and every content call dies with «Неизвестный клиент».
    const client = session ? getClientById(db, session.clientId) : null;
    if (token && !client) clearSessionCookie(c);
    return c.json({
      success: true,
      data: {
        authenticated: Boolean(client),
        mustChangePassword: client?.mustChangePassword ?? false,
        totpEnabled: client?.totpEnabled ?? false,
      },
    });
  });

  /**
   * POST /password — the client changes their own password. This endpoint is
   * the whole point of `must_change_password`: before it existed a client
   * literally could not change the password they were handed (audit H-10).
   *
   * Authenticated (sessionAuth covers it — `/api/auth/password` is NOT in
   * PUBLIC_API_PATHS) and re-verifies the current password anyway, so a stolen
   * cookie alone cannot lock the real owner out.
   */
  app.post('/password', zValidator('json', changePasswordSchema), async (c) => {
    const db = c.get('db');
    const clientId = c.get('clientId');
    const sessionId = c.get('sessionId');
    const client = getClientById(db, clientId);
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    const { currentPassword, newPassword } = c.req.valid('json');
    if (!(await verifyPassword(currentPassword, client.passwordHash))) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Текущий пароль неверен' } },
        401,
      );
    }

    try {
      assertPasswordAcceptable(newPassword);
    } catch (err) {
      if (err instanceof WeakPasswordError) {
        return c.json(
          { success: false, error: { code: 'WEAK_PASSWORD', message: err.message } },
          400,
        );
      }
      throw err;
    }

    const passwordHash = await hashPassword(newPassword);
    // Own session kept, every other device dropped: the reason to change a
    // password is usually "someone else may have it", and leaving their session
    // alive would make the change cosmetic.
    const revoked = db.transaction((tx) => {
      tx.update(portalClients)
        .set({ passwordHash, mustChangePassword: false })
        .where(eq(portalClients.id, clientId))
        .run();
      return revokeAllForClient(tx as unknown as DbClient, clientId, {
        exceptSessionId: sessionId,
      });
    });

    return c.json({ success: true, data: { changed: true, revokedSessions: revoked } });
  });

  /**
   * POST /totp/setup — generates a secret and stores it ENCRYPTED but INACTIVE.
   * Returns the base32 secret and the `otpauth://` URI once, for the client to
   * scan/type into their authenticator. TOTP only starts being demanded at
   * login after /totp/enable proves a live code, so a client who loses the
   * setup screen halfway through is not locked out of their own portal.
   */
  app.post('/totp/setup', zValidator('json', totpSetupSchema), async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }
    if (client.totpEnabled) {
      return c.json(
        {
          success: false,
          error: { code: 'TOTP_ALREADY_ENABLED', message: 'Двухфакторная защита уже включена' },
        },
        409,
      );
    }
    if (!(await verifyPassword(c.req.valid('json').password, client.passwordHash))) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Текущий пароль неверен' } },
        401,
      );
    }

    const secret = generateTotpSecret();
    db.update(portalClients)
      .set({
        totpSecret: encrypt(secret, encryptionKey),
        totpEnabled: false,
        totpLastCounter: null,
      })
      .where(eq(portalClients.id, client.id))
      .run();

    return c.json({
      success: true,
      data: { secret, otpauthUri: otpauthUri({ secretBase32: secret, account: client.email }) },
    });
  });

  app.post('/totp/enable', zValidator('json', totpEnableSchema), async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }
    if (!client.totpSecret) {
      return c.json(
        {
          success: false,
          error: {
            code: 'TOTP_NOT_SET_UP',
            message: 'Сначала настройте приложение-аутентификатор',
          },
        },
        400,
      );
    }
    if (!(await verifyPassword(c.req.valid('json').password, client.passwordHash))) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Текущий пароль неверен' } },
        401,
      );
    }

    let matchedCounter: number | null = null;
    try {
      matchedCounter = matchingTotpCounter(
        decrypt(client.totpSecret, encryptionKey),
        c.req.valid('json').code,
      );
    } catch (err) {
      console.error('TOTP secret could not be read for client', client.id, err);
    }
    if (matchedCounter === null) {
      return c.json(
        { success: false, error: { code: 'TOTP_INVALID', message: 'Неверный код подтверждения' } },
        400,
      );
    }

    db.update(portalClients)
      // Enrolment proves the authenticator works; it is not a login assertion.
      // The same still-visible code may be used once for the first login.
      .set({ totpEnabled: true, totpLastCounter: null })
      .where(eq(portalClients.id, client.id))
      .run();
    return c.json({ success: true, data: { totpEnabled: true } });
  });

  /**
   * POST /totp/disable — requires the CURRENT PASSWORD, not just a live
   * session: turning the second factor off is exactly what someone with a
   * stolen cookie would want to do first.
   */
  app.post('/totp/disable', zValidator('json', totpDisableSchema), async (c) => {
    const db = c.get('db');
    const client = getClientById(db, c.get('clientId'));
    if (!client) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Неизвестный клиент' } },
        401,
      );
    }

    if (!(await verifyPassword(c.req.valid('json').password, client.passwordHash))) {
      return c.json(
        { success: false, error: { code: 'UNAUTHORIZED', message: 'Текущий пароль неверен' } },
        401,
      );
    }

    db.update(portalClients)
      .set({ totpSecret: null, totpEnabled: false, totpLastCounter: null })
      .where(eq(portalClients.id, client.id))
      .run();
    return c.json({ success: true, data: { totpEnabled: false } });
  });

  return app;
}
