import { Hono } from 'hono';
import type { DbClient } from '@fd/db';
import { requirePermission } from '../middleware/permissions.js';
import { listAudit, listAuditEvents } from '../services/audit-service.js';

/**
 * The audit trail, read-only (task П4). Behind `manage_users` — the same
 * permission that creates accounts — so an admin cannot read the log that
 * records what admins do.
 *
 * Read-only by design: there is no route that edits or deletes an entry, and
 * there must not be. Retention (90 days) is swept by the daily cleanup job, not
 * by anything a session can reach.
 */

type Env = {
  Variables: {
    db: DbClient;
  };
};

const app = new Hono<Env>();

app.use('*', requirePermission('manage_users'));

app.get('/', (c) => {
  const db = c.get('db');
  const limitRaw = Number(c.req.query('limit') ?? 200);
  const event = c.req.query('event');
  return c.json({
    success: true,
    data: {
      entries: listAudit(db, {
        limit: Number.isFinite(limitRaw) ? limitRaw : 200,
        event: event && event.length > 0 ? event : undefined,
      }),
      events: listAuditEvents(db),
    },
  });
});

export default app;
