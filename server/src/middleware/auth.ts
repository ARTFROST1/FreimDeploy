import type { MiddlewareHandler } from 'hono';
import { eq } from 'drizzle-orm';
import { settings } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Role } from '@fd/shared';
import { validateSession, revokeSessionsForUser } from '../services/session-service.js';
import { readSessionCookie } from '../routes/auth.js';
import { getUserById } from '../services/user-service.js';

/**
 * Who is making this request (task П4). Set by `authMiddleware` on every
 * non-public `/api/*` call and read by `requirePermission` and the routes.
 */
export interface CurrentUserContext {
  id: string;
  username: string;
  displayName: string | null;
  role: Role;
  sessionId: string;
}

const PUBLIC_PATHS = new Set([
  '/api/auth/login',
  // Issues the proof-of-work captcha challenge the login form must solve, so it
  // necessarily precedes authentication. Safe to expose: challenges are
  // HMAC-signed rather than stored, so this endpoint holds no state and reveals
  // nothing about the install.
  '/api/auth/challenge',
  '/api/settings/setup',
  '/api/settings/setup-status',
  // External watchdog endpoint (stage 6 task 1, spec §12.3): a silence/deadman
  // detector must live OUTSIDE this host and therefore has no admin session to
  // send. It carries its own bearer token instead, checked inside the route
  // itself (routes/backups.ts's GET /health) against `settings`' hashed
  // `backup_health_token_hash` — this exemption does NOT mean unauthenticated,
  // it means "authenticated a different way".
  '/api/backups/health',
  // POST /api/webhooks/github-app (task П3): GitHub's own delivery for the
  // App-wide webhook (push + installation events) arrives with no session
  // cookie, same reasoning as /api/webhooks/deploy/* below — authenticated
  // instead by the App's own webhook secret (HMAC over the raw body,
  // server/src/routes/webhooks.ts). A single fixed path (not a prefix): one
  // GitHub App has exactly one webhook URL total, unlike the per-project
  // /deploy/:projectId routes.
  '/api/webhooks/github-app',
]);

function isPublicPath(path: string): boolean {
  // /api/portal/* has its own bearer-token auth (portalAuthMiddleware) — the
  // admin session cookie is neither present nor relevant for those calls.
  //
  // /api/webhooks/deploy/* (task П1): git-hosting providers (GitHub/GitLab/
  // Gitea) POST here with no session cookie at all — the route authenticates
  // itself per-project via an HMAC/token secret verified against the raw
  // body (server/src/routes/webhooks.ts). A missing/wrong secret there
  // answers a uniform 401 WEBHOOK_REJECTED, same as this gate would, but
  // without ever touching the admin session machinery.
  //
  // /api/github-app/callback and /api/github-app/install-callback (task П3)
  // are DELIBERATELY NOT here: those GET callbacks run in the already-logged-
  // in owner's browser (GitHub redirects it back after the manifest form /
  // install step), so they stay behind the normal session gate — see
  // docs/map/security.md.
  return (
    PUBLIC_PATHS.has(path) ||
    path.startsWith('/api/portal/') ||
    path.startsWith('/api/webhooks/deploy/')
  );
}

export const authMiddleware: MiddlewareHandler = async (c, next) => {
  if (isPublicPath(c.req.path)) {
    return next();
  }

  const db: DbClient = c.get('db');

  const row = await db.query.settings.findFirst({
    where: eq(settings.key, 'session_secret'),
  });

  if (!row) {
    // No session secret means setup hasn't run — tell client setup is required
    return c.json(
      {
        success: false,
        error: { code: 'SETUP_REQUIRED', message: 'Setup required' },
        setupRequired: true,
      },
      403,
    );
  }

  // DB-backed session: a revoked/expired token is rejected immediately, unlike
  // the old stateless HMAC token (AUDIT T2.1).
  // Prefers the __Host- prefixed cookie, falling back to the bare name so the
  // documented plain-HTTP bare-IP install keeps working.
  const session = validateSession(db, readSessionCookie(c));
  if (!session) {
    // SESSION_EXPIRED, не UNAUTHORIZED: это единственный 401, который значит
    // «войди заново». Защищённые действия (отключить TOTP, сменить пароль) тоже
    // отвечают 401 на неверный пароль — с кодом UNAUTHORIZED, — и клиент по коду
    // отличает одно от другого. Раньше коды совпадали, и неверный пароль при
    // отключении TOTP выкидывал из ЖИВОЙ сессии на страницу входа (QA F-48).
    return c.json(
      { success: false, error: { code: 'SESSION_EXPIRED', message: 'Сессия истекла' } },
      401,
    );
  }

  {
    // Resolve the account behind the session (task П4).
    //
    // A null `userId` is treated as a DEAD session, never as "probably the
    // owner". Migration 0027 backfills every session that existed at upgrade
    // time, so after it there is no legitimate null — which means any null that
    // does appear (a row written by a stale process, a restored database, a
    // future bug) would be handed the maximum privilege set by a fallback. That
    // is fail-open privilege escalation on a panel whose sessions are root over
    // SSH everywhere; the compatibility cost of failing closed is one re-login
    // for a cookie the migration somehow missed.
    const user = session.userId ? getUserById(db, session.userId) : null;

    if (!user) {
      // Either no account is attached, or the account is gone. Its sessions are
      // cascade-deleted, so reaching the second case means the row vanished some
      // other way; treat the cookie as dead either way.
      return c.json(
        { success: false, error: { code: 'SESSION_EXPIRED', message: 'Сессия истекла' } },
        401,
      );
    }

    if (user.disabled) {
      // Disabling an account must take effect on the NEXT request, not at the
      // next login — otherwise "revoke access" leaves a live 24h session behind.
      // Belt and braces: the users route revokes on disable too, and this catches
      // a row disabled by any other path (a CLI, a restored database).
      revokeSessionsForUser(db, user.id);
      return c.json(
        {
          success: false,
          error: { code: 'SESSION_EXPIRED', message: 'Доступ к панели отключён' },
        },
        401,
      );
    }

    const currentUser: CurrentUserContext = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      // The stored string is passed through UNCOERCED. Mapping an unrecognised
      // role onto `operator` would look defensive and be the opposite: it hands
      // `view`+`deploy` to a role this build cannot reason about (a database
      // restored from a newer panel, say). `roleHasPermission` returns false for
      // anything it does not know, so an unknown role ends up holding nothing.
      role: user.role as Role,
      sessionId: session.id,
    };
    c.set('user', currentUser);
  }

  return next();
};
