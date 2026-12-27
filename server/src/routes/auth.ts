import { Hono, type Context } from 'hono';
import { setCookie, deleteCookie, getCookie } from 'hono/cookie';
import { zValidator } from '../lib/validator.js';
import type { DbClient } from '@fd/db';
import { loginSchema, permissionsForRole } from '@fd/shared';
import { verifyPassword, DUMMY_PASSWORD_HASH } from '../lib/crypto.js';
import {
  createSession,
  revokeSession,
  pruneExpiredSessions,
  listSessions,
  revokeSessionById,
} from '../services/session-service.js';
import { getClientIp, isTrustedPeer } from '../middleware/ip-whitelist.js';
import { issueChallenge, verifySolution } from '../lib/pow-captcha.js';
import { getLockStatus, recordAttempt } from '../services/login-attempt-service.js';
import { verifySecondFactor } from '../services/totp-service.js';
import { getUserByUsername, recordLogin } from '../services/user-service.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { currentUser } from '../middleware/permissions.js';

export const SESSION_COOKIE = 'fd_session';
/**
 * `__Host-` prefixed alias, used whenever the request arrives over TLS.
 *
 * The prefix is browser-ENFORCED: a cookie so named is only accepted if it is
 * Secure, Path=/, and carries no Domain attribute. That is what structurally
 * prevents a sibling subdomain — and this platform gives every project
 * `<name>.<platform_domain>` by design, with customer-controlled content on it —
 * from setting `fd_session` for the parent domain and fixating the operator's
 * session (AUDIT Zone A MED).
 *
 * The bare name is still read as a fallback so the documented plain-HTTP
 * bare-IP install keeps working; over TLS the prefixed cookie wins.
 */
export const SESSION_COOKIE_HOST = '__Host-fd_session';

/**
 * Whether the session cookie should carry the Secure flag — decided PER REQUEST
 * from the scheme the request actually arrived on.
 *
 * Defaulting to Secure whenever NODE_ENV=production (AUDIT T4.10) made a fresh
 * install unusable: the installer serves the panel on http://IP:PORT until a
 * domain is configured, the browser silently drops a Secure cookie over plain
 * HTTP, and every login bounced straight back to the login page. Keying off the
 * request scheme keeps both paths working and correct at once.
 *
 * `x-forwarded-proto` is only honoured when the peer is a DECLARED trusted proxy
 * (PANEL_TRUSTED_PROXIES). Reading it unconditionally let a request arriving over
 * HTTPS with a spoofed `x-forwarded-proto: http` be issued a non-Secure cookie,
 * which the browser would then also send over plain HTTP — silently downgrading
 * a correctly configured install (AUDIT Zone A MED).
 */
export function shouldUseSecureCookie(c: Context): boolean {
  if (process.env.PANEL_INSECURE_COOKIES === '1') return false;
  if (process.env.PANEL_FORCE_SECURE_COOKIES === '1') return true;
  if (isTrustedPeer(c)) {
    const forwarded = c.req.header('x-forwarded-proto');
    if (forwarded) return forwarded.split(',')[0]!.trim() === 'https';
  }
  return new URL(c.req.url).protocol === 'https:';
}

/** Set the session cookie consistently (login, setup, post-password-change). */
export function setSessionCookie(c: Context, token: string, maxAgeSec: number): void {
  const secure = shouldUseSecureCookie(c);
  setCookie(c, secure ? SESSION_COOKIE_HOST : SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure,
    path: '/',
    maxAge: maxAgeSec,
  });
}

/** Read the session token, preferring the hardened `__Host-` cookie. */
export function readSessionCookie(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE_HOST) ?? getCookie(c, SESSION_COOKIE);
}

function clearSessionCookies(c: Context): void {
  // Both names are cleared because an install can switch between them (a domain
  // gets configured, TLS starts terminating) and a stale cookie under the other
  // name would otherwise linger.
  //
  // `secure: true` is REQUIRED on the __Host- variant: the prefix rules are
  // enforced by the cookie serializer itself, so deleting it without Secure
  // throws — which turned logout into a 500 (caught by the integration test).
  deleteCookie(c, SESSION_COOKIE_HOST, { path: '/', secure: true });
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
}

type Env = {
  Variables: {
    db: DbClient;
  };
};

const app = new Hono<Env>();

/**
 * Uniform "these credentials do not work" answer (task П4).
 *
 * The message must be identical for an unknown account, a disabled one and a
 * wrong password. Anything else turns the login form into an account
 * enumeration oracle, which on a panel with named users is a real gain for an
 * attacker: knowing `ivan` exists narrows the guessing to one person's habits.
 * The old single-account panel could say «Неверный пароль» because there was
 * nothing to enumerate.
 *
 * The «поле пустое» refusal added by F-25 lives one layer above this, in
 * `loginSchema`: it is a 400 produced before any account is looked up, it is the
 * same string whatever was (not) typed, and it therefore cannot become the
 * second half of an oracle pair. Never move that check into this handler with a
 * per-account message.
 */
function rejectCredentials(c: Context) {
  return c.json(
    {
      success: false,
      error: { code: 'UNAUTHORIZED', message: 'Неверное имя пользователя или пароль' },
    },
    401,
  );
}

/**
 * GET /challenge — issue a proof-of-work captcha.
 *
 * Unauthenticated by necessity (it precedes login) and cheap: challenges are
 * HMAC-signed rather than stored, so this endpoint keeps no state.
 */
app.get('/challenge', (c) => {
  return c.json({ success: true, data: issueChallenge() });
});

/**
 * POST /login — the single highest-value endpoint in the product. A successful
 * login yields root over SSH on every managed server, so the order of checks is
 * deliberate:
 *
 *   1. lockout   — cheapest, and must precede any scrypt work so a locked-out
 *                  attacker cannot use login as a CPU-exhaustion primitive.
 *   2. captcha   — proves the client spent CPU before we spend ours.
 *   3. password  — async scrypt, off the event loop.
 *   4. TOTP      — only after the password is known-good, so the code is never
 *                  an oracle for whether the password was right.
 *
 * Every terminal branch records an attempt, which is what feeds both the
 * lockout counter and the audit trail.
 */
app.post('/login', zValidator('json', loginSchema), async (c) => {
  const { username, password, totpCode, recoveryCode, pow } = c.req.valid('json');
  const db = c.get('db');
  const ip = getClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;
  // The submitted name, and nothing else (F-25, 2026-08-30). It used to fall
  // back to `DEFAULT_LOGIN_USERNAME` when the field was empty, i.e. a blank form
  // silently logged in the most privileged account; the owner chose «имя
  // обязательно всегда» over that convenience.
  //
  // No `|| DEFAULT` guard remains ON PURPOSE: `loginSchema` trims, lowercases
  // and then refuses an empty result, so by the time the handler runs `username`
  // is a non-empty string. That is also what keeps the LOCKOUT KEY honest —
  // `getLockStatus(db, account)` must never be handed `''`, or every blank
  // submission from every source would share one counter that nobody can
  // attribute (and that anyone could hold shut).
  const account = username;
  const ctx = { ip, userAgent, account };

  // 1. Lockout — persistent, keyed on the account, so rotating source IPs or
  //    restarting the process does not reset it. Now keyed on the SUBMITTED
  //    username rather than the constant 'admin': the per-account semantics the
  //    single-account panel had are preserved for `owner`, and each new account
  //    gets its own counter instead of sharing one that anybody could hold shut.
  const lock = getLockStatus(db, account);
  if (lock.locked) {
    recordAttempt(db, false, { ...ctx, stage: 'locked' });
    return c.json(
      {
        success: false,
        error: {
          code: 'ACCOUNT_LOCKED',
          message: `Слишком много неудачных попыток входа. Повторите через ${lock.retryAfterSec} с.`,
          retryAfterSec: lock.retryAfterSec,
        },
      },
      429,
    );
  }

  // 2. Proof-of-work. Enforced unless explicitly disabled — a install that has
  //    not shipped the new UI yet can set FD_REQUIRE_POW=0 for one upgrade
  //    window, but the default is on.
  const powRequired = process.env.FD_REQUIRE_POW !== '0';
  if (powRequired) {
    if (!pow) {
      return c.json(
        {
          success: false,
          error: {
            code: 'POW_REQUIRED',
            message: 'Требуется проверка браузера. Обновите страницу входа.',
          },
        },
        400,
      );
    }
    const verdict = verifySolution(pow);
    if (!verdict.ok) {
      recordAttempt(db, false, { ...ctx, stage: 'captcha' });
      return c.json(
        {
          success: false,
          error: {
            code: 'POW_INVALID',
            message: 'Проверка браузера не пройдена. Обновите страницу и попробуйте снова.',
            reason: verdict.reason,
          },
        },
        400,
      );
    }
  }

  // 3. Password — now against the account's own row (task П4).
  //
  //    The user lookup deliberately happens HERE, after the lockout and captcha
  //    gates: doing it earlier would let an unauthenticated client probe which
  //    accounts exist, without spending a single PoW cycle.
  const user = getUserByUsername(db, account);

  // scrypt runs on EVERY path, including the ones already doomed (review I1).
  // The obvious `user ? await verify(...) : false` skips ~50 ms of derivation
  // for an unknown or disabled account, and that gap answers "does `ivan`
  // exist?" over a handful of requests — exactly the enumeration the uniform
  // error message below exists to prevent. `DUMMY_PASSWORD_HASH` is a
  // well-formed hash nothing derives to, so the doomed branches do the same
  // work and then throw the result away.
  const passwordOk = await verifyPassword(password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
  if (!user || user.disabled || !passwordOk) {
    // A disabled account fails exactly like a wrong password, and costs the same
    // scrypt work: neither the code nor the timing may say "this account is real
    // but switched off".
    recordAttempt(db, false, { ...ctx, stage: 'password' });
    recordAudit(db, {
      event: AUDIT_EVENTS.loginFailed,
      userId: user?.id ?? null,
      username: account,
      ip,
      details: { stage: 'password' },
    });
    return rejectCredentials(c);
  }

  // 4. Second factor, only once the password is known-good.
  if (user.totpEnabled) {
    if (!totpCode && !recoveryCode) {
      // Not an attempt failure: the password was correct. Returning a distinct
      // code lets the UI reveal the second field without burning a lockout slot.
      return c.json(
        {
          success: false,
          error: {
            code: 'TOTP_REQUIRED',
            message: 'Введите 6-значный код из приложения-аутентификатора',
          },
        },
        401,
      );
    }

    const verdict = verifySecondFactor(db, user.id, { totpCode, recoveryCode });

    if (!verdict.ok) {
      recordAttempt(db, false, { ...ctx, stage: recoveryCode ? 'recovery' : 'totp' });
      recordAudit(db, {
        event: AUDIT_EVENTS.loginFailed,
        userId: user.id,
        username: user.username,
        ip,
        details: { stage: recoveryCode ? 'recovery' : 'totp', locked: verdict.locked },
      });
      // The second-factor lock (5 misses → 15 min) is narrower than the account
      // lockout above and answers with its own code, so the UI can say "wait"
      // rather than "wrong code" forever.
      if (verdict.locked) {
        return c.json(
          {
            success: false,
            error: {
              code: 'TOTP_LOCKED',
              message: `Слишком много неверных кодов. Повторите через ${Math.ceil(verdict.retryAfterSec / 60)} мин.`,
              retryAfterSec: verdict.retryAfterSec,
            },
          },
          429,
        );
      }
      return c.json(
        {
          success: false,
          error: {
            code: 'TOTP_INVALID',
            message: recoveryCode ? 'Резервный код недействителен' : 'Неверный код подтверждения',
          },
        },
        401,
      );
    }
  }

  recordAttempt(db, true, ctx);
  recordLogin(db, user.id);
  recordAudit(db, {
    event: AUDIT_EVENTS.loginOk,
    userId: user.id,
    username: user.username,
    ip,
    details: { role: user.role },
  });

  // Opportunistically drop expired rows so the table stays small.
  pruneExpiredSessions(db);

  const { token, maxAgeSec } = createSession(db, {
    userId: user.id,
    userAgent,
    ip,
  });
  setSessionCookie(c, token, maxAgeSec);

  return c.json({
    success: true,
    data: {
      authenticated: true,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role: user.role,
        permissions: permissionsForRole(user.role),
      },
    },
  });
});

app.post('/logout', (c) => {
  const db = c.get('db');
  const me = currentUser(c);
  if (me) {
    recordAudit(db, {
      event: AUDIT_EVENTS.logout,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
    });
  }
  // Revoke the session server-side, not just clear the cookie (AUDIT T2.1).
  revokeSession(db, readSessionCookie(c));
  clearSessionCookies(c);
  return c.json({ success: true, data: { loggedOut: true } });
});

/**
 * Who am I. The UI polls this (it also refreshes the idle timer), and since
 * task П4 it is also how the panel learns which controls to render: the
 * permission list comes from the same `permissionsForRole` the server gates
 * with, so a hidden button is exactly a refused request.
 */
app.get('/check', (c) => {
  const me = currentUser(c);
  return c.json({
    success: true,
    data: {
      authenticated: true,
      user: me
        ? {
            id: me.id,
            username: me.username,
            displayName: me.displayName,
            role: me.role,
            permissions: permissionsForRole(me.role),
          }
        : null,
    },
  });
});

/**
 * Active sessions, so the operator can spot an unfamiliar IP and kill it.
 * Scoped to the caller's own account (task П4) — this page manages your
 * devices, not everyone's.
 */
app.get('/sessions', (c) => {
  const me = currentUser(c);
  return c.json({
    success: true,
    data: {
      sessions: listSessions(c.get('db'), readSessionCookie(c), Date.now(), me?.id ?? null),
    },
  });
});

/**
 * Revoke one session by id. Refuses to kill the caller's own session — that is
 * what /logout is for, and silently logging yourself out of a "manage devices"
 * screen is a confusing footgun.
 */
app.delete('/sessions/:id', (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  const me = currentUser(c);
  const own = listSessions(db, readSessionCookie(c), Date.now(), me?.id ?? null).find(
    (s) => s.current,
  );
  if (own && own.id === id) {
    return c.json(
      {
        success: false,
        error: {
          code: 'BAD_REQUEST',
          message: 'Это текущая сессия — используйте выход из аккаунта',
        },
      },
      400,
    );
  }
  // Scoped to the caller: another account's session id answers 404, exactly
  // like an id that does not exist.
  if (!revokeSessionById(db, id, me?.id ?? null)) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Сессия не найдена' } },
      404,
    );
  }
  console.warn(`[auth] session ${id} revoked by admin from ip=${getClientIp(c)}`);
  return c.json({ success: true, data: { revoked: true } });
});

export default app;
