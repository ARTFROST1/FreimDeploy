import { Hono } from 'hono';
import { randomBytes } from 'node:crypto';
import type { DbClient } from '@fd/db';
import {
  enableCms,
  disableCms,
  getCmsStatus,
  portalAdminFetch,
  cmsDownErrorBody,
  restartCms,
  resolveProjectContentRoot,
  syncPortalContentRoots,
} from '../services/cms-service.js';
import { portalDomainSite } from '../services/caddy-service.js';
import { getProject, revokePortalApiKey } from '../services/project-service.js';
import { requirePermission } from '../middleware/permissions.js';

type Env = { Variables: { db: DbClient } };

/** Shape of a row in `GET /admin/clients` (Task 8's portal admin API). */
interface PortalClient {
  id: string;
  email: string;
  frostdeployProjectId: string;
  siteUrl: string;
  /** §5.3: подкаталог сайта в репо. `?` — портал прошлого релиза его не отдаёт. */
  contentRoot?: string | null;
  createdAt: string;
}

const app = new Hono<Env>();

// GET /status — current state of the client-CMS portal, plus whether a
// platform domain is configured. `enabled`/`active`/`url` already come out of
// getCmsStatus with the right semantics (url is null when there's no routable
// domain — see caddy-service.ts's portalDomainSite); platformDomainSet mirrors
// that same routability rule (derived via portalDomainSite itself, not a bare
// "row exists" check) so the UI can't unlock "Enable CMS" for a bare-IP
// platform_domain (e.g. `203.31.40.195`) that can never resolve `cms.<IP>`.
app.get('/status', requirePermission('view'), async (c) => {
  const db = c.get('db');
  const status = await getCmsStatus(db);
  const platformDomainSet = portalDomainSite(db) !== null;
  return c.json({ success: true, data: { ...status, platformDomainSet } });
});

// POST /enable — turns the portal on (idempotent). Per spec §4.1 this must
// never hard-block on a missing/unroutable platform domain: enableCms already
// returns `url: null` in that case, the UI decides what to show. The only
// failure this surfaces as an error is the post-restart healthcheck timing
// out, which comes back as a 502 so it reads distinctly from a client mistake.
app.post('/enable', requirePermission('manage_settings'), async (c) => {
  const db = c.get('db');
  try {
    const status = await enableCms(db);
    return c.json({ success: true, data: status });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to enable CMS';
    return c.json({ success: false, error: { code: 'CMS_ENABLE_FAILED', message } }, 502);
  }
});

// POST /disable — the "soft" switch (spec §4.2): stops/disables the unit but
// keeps portal.env and the portal DB in place. disableCms tolerates the unit
// already being stopped/absent (allowNonZero), so this isn't expected to
// throw in practice; still guarded so an unexpected failure comes back as a
// clean envelope instead of the raw Hono default-error shape.
app.post('/disable', requirePermission('manage_settings'), async (c) => {
  const db = c.get('db');
  try {
    const status = await disableCms(db);
    return c.json({ success: true, data: status });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to disable CMS';
    return c.json({ success: false, error: { code: 'CMS_DISABLE_FAILED', message } }, 500);
  }
});

// GET /clients — the portal's client list, enriched with the panel's own
// projectName (looked up locally by frostdeployProjectId; null when the
// project has since been deleted from the panel, so the UI can still show a
// stale client row instead of crashing on it).
app.get('/clients', requirePermission('view'), async (c) => {
  const db = c.get('db');

  let res: Response;
  try {
    res = await portalAdminFetch(db, '/admin/clients');
  } catch (err) {
    const down = cmsDownErrorBody(err);
    if (down) return c.json({ success: false, error: down }, 409);
    throw err;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return c.json(
      {
        success: false,
        error: { code: 'PORTAL_ERROR', message: text || `Portal responded with ${res.status}` },
      },
      502,
    );
  }

  const body = (await res.json()) as { data: PortalClient[] };
  // §5.3: подкаталог сайта портал получает ОДИН раз, при выдаче доступа.
  // Сменился rootDir web-сервиса — копия протухла, и клиент ломался молча
  // (все пути GitHub мимо). Здесь расхождение становится ВИДИМЫМ: панель
  // считает нужное значение той же выборкой, что и выдача доступа, и кладёт
  // его рядом. `contentRootStale` — то, на что вешается предупреждение и
  // кнопка «Обновить подкаталог» (POST /sync-content-roots ниже).
  const enriched = body.data.map((client) => {
    const expected = resolveProjectContentRoot(db, client.frostdeployProjectId);
    const current = client.contentRoot ?? null;
    return {
      ...client,
      projectName: getProject(db, client.frostdeployProjectId)?.name ?? null,
      expectedContentRoot: expected ?? null,
      // Проект, которого панель уже не знает (expected === undefined), не
      // «протух» — правильного значения для него просто не существует.
      contentRootStale: expected !== undefined && expected !== current,
    };
  });

  return c.json({ success: true, data: enriched });
});

// POST /sync-content-roots — приводит `content_root` всех клиентов портала к
// rootDir web-сервиса их проектов. Ручное действие владельца (вкладка CMS):
// смена rootDir живёт в настройках проекта и ничего о портале не знает, а
// раньше единственной починкой был отзыв и повторная выдача доступа — новый
// пароль и новый ключ клиенту из-за переезда каталога. Отчёт возвращается
// целиком (updated/skipped/failed/unavailable) — выключенный портал это не
// ошибка запроса, а строка отчёта.
app.post('/sync-content-roots', requirePermission('manage_projects'), async (c) => {
  const db = c.get('db');
  const report = await syncPortalContentRoots(db);
  return c.json({ success: true, data: report });
});

// POST /clients/:id/reset-password — the panel generates a new plaintext
// password (same recipe as grant-access: randomBytes(12).toString('base64url'))
// and PATCHes it into the portal; returned once, here, and never stored.
app.post('/clients/:id/reset-password', requirePermission('manage_projects'), async (c) => {
  const db = c.get('db');
  const id = c.req.param('id');
  // 12 random bytes -> 16 base64url chars (~96 bits). Was 9 bytes = exactly 12
  // chars, sitting on the portal's >=12 minimum with zero margin.
  const password = randomBytes(12).toString('base64url');

  let res: Response;
  try {
    res = await portalAdminFetch(db, `/admin/clients/${id}/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
  } catch (err) {
    const down = cmsDownErrorBody(err);
    if (down) return c.json({ success: false, error: down }, 409);
    throw err;
  }

  if (res.status === 404) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Клиент не найден' } },
      404,
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return c.json(
      {
        success: false,
        error: { code: 'PORTAL_ERROR', message: text || `Portal responded with ${res.status}` },
      },
      502,
    );
  }

  return c.json({ success: true, data: { password } });
});

// DELETE /clients/:id — removes the client from the portal, then revokes the
// project's portal-key (same effect as DELETE /:id/portal-key in projects.ts).
// The client row itself doesn't carry frostdeployProjectId back from a bare
// DELETE, so the list is fetched first to resolve it. A revoke failure (e.g.
// the project was already deleted from the panel) must not fail the overall
// request — the client is already gone from the portal at that point — so
// it's surfaced as a `warning` instead.
app.delete('/clients/:id', requirePermission('manage_projects'), async (c) => {
  const db = c.get('db');
  const id = c.req.param('id');

  let listRes: Response;
  try {
    listRes = await portalAdminFetch(db, '/admin/clients');
  } catch (err) {
    const down = cmsDownErrorBody(err);
    if (down) return c.json({ success: false, error: down }, 409);
    throw err;
  }

  if (!listRes.ok) {
    const text = await listRes.text().catch(() => '');
    return c.json(
      {
        success: false,
        error: {
          code: 'PORTAL_ERROR',
          message: text || `Portal responded with ${listRes.status}`,
        },
      },
      502,
    );
  }

  const listBody = (await listRes.json()) as { data: PortalClient[] };
  const client = listBody.data.find((item) => item.id === id);
  if (!client) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'Клиент не найден' } },
      404,
    );
  }

  const delRes = await portalAdminFetch(db, `/admin/clients/${id}`, { method: 'DELETE' });
  if (!delRes.ok) {
    const text = await delRes.text().catch(() => '');
    return c.json(
      {
        success: false,
        error: {
          code: 'PORTAL_ERROR',
          message: text || `Portal responded with ${delRes.status}`,
        },
      },
      502,
    );
  }

  let warning: string | undefined;
  try {
    const revoked = revokePortalApiKey(db, client.frostdeployProjectId);
    if (!revoked) warning = 'Проект не найден — portal-key не отозван';
  } catch (err) {
    warning = err instanceof Error ? err.message : 'Не удалось отозвать portal-key проекта';
  }

  return c.json({
    success: true,
    data: warning ? { deleted: true, warning } : { deleted: true },
  });
});

// POST /restart — restarts the fd-portal unit (manual recovery action).
app.post('/restart', requirePermission('manage_settings'), async (c) => {
  try {
    await restartCms();
    return c.json({ success: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to restart CMS';
    return c.json({ success: false, error: { code: 'CMS_RESTART_FAILED', message } }, 500);
  }
});

export default app;
