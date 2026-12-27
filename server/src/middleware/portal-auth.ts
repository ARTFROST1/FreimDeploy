import type { MiddlewareHandler } from 'hono';
import type { DbClient } from '@fd/db';
import { verifyPortalApiKeyForProject } from '../services/project-service.js';

/**
 * Пути `/api/portal/projects/<id>/…` → `<id>`, иначе `null`.
 *
 * Читаем id из пути, а не из `c.req.param('id')`, потому что роутер вешает
 * этот guard как `app.use('*')` ради fail-closed-покрытия будущих маршрутов,
 * а в Hono middleware с wildcard-паттерном НЕ получает параметров маршрута:
 * `param('id')` там `undefined`. Пока это читалось через `param`, guard бил
 * 401 на КАЖДЫЙ запрос, и публикация из CMS-портала коммитила в GitHub, но
 * никогда не запускала пересборку (живой прогон 2026-08-30, CMS-F6; регрессия
 * приехала с c0e77a4, где `app.use('/projects/:id/*')` стал `app.use('*')`).
 *
 * Совпадение ищется по хвосту пути, а не по полному префиксу, чтобы точка
 * монтирования роутера («/api/portal») могла переехать, не ломая авторизацию.
 */
function projectIdFromPath(path: string): string | null {
  return /(?:^|\/)projects\/([^/?#]+)(?:\/|$)/.exec(path)?.[1] ?? null;
}

/**
 * Authorizes /api/portal/* — a bearer token scoped to exactly one project,
 * completely independent of the admin session cookie. Returns a uniform 401
 * for "wrong key" and "no such project" alike, so this endpoint can't be used
 * to enumerate project ids.
 */
export const portalAuthMiddleware: MiddlewareHandler = async (c, next) => {
  const db: DbClient = c.get('db');
  const projectId = c.req.param('id') ?? projectIdFromPath(c.req.path);

  const authHeader = c.req.header('authorization');
  const key = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;

  if (!projectId || !key || !verifyPortalApiKeyForProject(db, projectId, key)) {
    return c.json(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid portal API key' } },
      401,
    );
  }

  await next();
};
