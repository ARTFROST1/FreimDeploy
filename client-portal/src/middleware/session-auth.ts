import type { MiddlewareHandler } from 'hono';
import { readSessionToken, clearSessionCookie } from '../lib/session-cookie.js';
import { validateSession } from '../services/session-service.js';
import type { DbClient } from '../db/client.js';

/**
 * The ONLY endpoints under `/api/` that may be reached without a session.
 *
 * EXACT matches, not prefixes. The previous wiring was the mirror image of
 * this — index.ts listed the prefixes that WERE protected
 * (`/api/content/*`, `/api/deploy-status`, `/api/me`, `/api/me/*`) — so every
 * route added later defaulted to PUBLIC unless someone remembered to extend
 * that list. This set is the whole allowlist; anything not in it, existing or
 * added tomorrow, is authenticated. A prefix here (`/api/auth/*`) would have
 * re-opened the same hole, since `/api/auth/password` and the TOTP routes must
 * be authenticated.
 */
export const PUBLIC_API_PATHS: ReadonlySet<string> = new Set([
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/check',
  '/api/auth/challenge',
]);

function unauthorized(): { success: false; error: { code: string; message: string } } {
  return { success: false, error: { code: 'UNAUTHORIZED', message: 'Не авторизован' } };
}

/**
 * Deny-by-default session gate for `/api/*`.
 *
 * Looks the opaque cookie token up in `portal_sessions` (see
 * services/session-service.ts) instead of verifying a self-contained HMAC
 * blob: that is what makes logout, a password change and an owner-initiated
 * kill actually end a session (audit H-9). It also enforces the idle timeout,
 * since "when was this session last used" only exists server-side.
 *
 * Keeps setting `clientId` exactly as before, so no route handler changes.
 * `sessionId` is set alongside it for the handlers that need to spare the
 * caller's own session when revoking the others (POST /api/auth/password).
 */
export function createSessionAuthMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    if (PUBLIC_API_PATHS.has(c.req.path)) {
      await next();
      return;
    }

    const token = readSessionToken(c);
    if (!token) return c.json(unauthorized(), 401);

    const db = c.get('db') as DbClient;
    const session = validateSession(db, token);
    if (!session) {
      // The cookie is dead (unknown, revoked, expired or idled out) — clear it
      // so the SPA's next load goes straight to the login form instead of
      // retrying with a token that can never work again.
      clearSessionCookie(c);
      return c.json(unauthorized(), 401);
    }

    c.set('clientId', session.clientId);
    c.set('sessionId', session.sessionId);
    await next();
  };
}
