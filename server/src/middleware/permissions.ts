import type { MiddlewareHandler } from 'hono';
import type { Context } from 'hono';
import { roleHasPermission, type Permission } from '@fd/shared';
import type { CurrentUserContext } from './auth.js';

/**
 * Route-level authorisation (task П4).
 *
 * Donor pattern — dokploy (Apache-2.0):
 * apps/dokploy/server/api/trpc.ts's `withPermission`. A factory rather than one
 * middleware reading a route table, for the same reason it works there: the
 * permission is written on the route itself, so adding a route without deciding
 * its permission is visible in the diff instead of silently inheriting whatever
 * the table's fallback is.
 *
 * FAIL CLOSED in every direction: no user on the context (which would mean the
 * session gate somehow let an anonymous request through), an unknown role
 * string (a database restored from a newer panel), or a role that simply lacks
 * the permission — all 403. The one thing this must never do is default to
 * "allow" because it could not work out the answer.
 */
export function requirePermission(permission: Permission): MiddlewareHandler {
  return async (c, next) => {
    const user = c.get('user') as CurrentUserContext | undefined;

    if (!user) {
      // Not SESSION_EXPIRED: the client must not bounce to /login over an
      // authorisation problem (ui.md invariant 3).
      return c.json(
        {
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: 'Нет доступа к этому действию',
          },
        },
        403,
      );
    }

    if (!roleHasPermission(user.role, permission)) {
      return c.json(
        {
          success: false,
          error: {
            code: 'FORBIDDEN',
            message: forbiddenMessage(permission),
          },
        },
        403,
      );
    }

    return next();
  };
}

const PERMISSION_LABELS: Record<Permission, string> = {
  view: 'просмотр панели',
  deploy: 'запуск деплоев',
  manage_projects: 'управление проектами и доменами',
  manage_servers: 'управление серверами и бэкапами',
  manage_settings: 'изменение настроек панели',
  manage_users: 'управление аккаунтами',
};

function forbiddenMessage(permission: Permission): string {
  return `Недостаточно прав: требуется «${PERMISSION_LABELS[permission]}». Обратитесь к владельцу панели.`;
}

/** Read the caller from the context — helper so routes do not repeat the cast. */
export function currentUser(c: Context): CurrentUserContext | undefined {
  return c.get('user') as CurrentUserContext | undefined;
}

/**
 * The caller, or a throw. Only for code paths that are already behind
 * `requirePermission` (or the session gate), where "no user" is a bug, not a
 * request an anonymous client can make.
 */
export function requireUser(c: Context): CurrentUserContext {
  const user = currentUser(c);
  if (!user) throw new Error('No authenticated user on the context');
  return user;
}
