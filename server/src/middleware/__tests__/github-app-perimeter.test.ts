/**
 * Task П3 review fix L4: the GitHub App perimeter had NO test exercising the
 * real middleware stack (only the pure `csrfVerdict` helper and, separately,
 * `createWebhooksRouter` mounted alone with no auth/csrf/ip-whitelist in
 * front — see `webhooks.test.ts`). This mirrors the pattern
 * `ip-whitelist.test.ts` already uses for task П1's
 * `/api/webhooks/deploy/*` exclusion, against the SAME three middlewares
 * stacked in production order (`server/src/index.ts`):
 * ipWhitelistMiddleware -> csrfProtection -> authMiddleware.
 *
 *  - POST /api/webhooks/github-app: public (no session), outside CSRF (no
 *    Origin/Referer needed), outside the IP allowlist.
 *  - GET /api/github-app/callback: the opposite on all three — it is NOT
 *    public, so it 401s without a session (safe methods skip CSRF anyway,
 *    and the IP allowlist is off by default, so those two are inert here —
 *    the point of this second block is specifically that it is NOT in
 *    PUBLIC_PATHS/the prefix exemptions).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { authMiddleware } from '../auth.js';
import { csrfProtection } from '../csrf.js';
import { ipWhitelistMiddleware } from '../ip-whitelist.js';
import { setSetting } from '../../services/settings-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Same order as server/src/index.ts.
  app.use('/api/*', ipWhitelistMiddleware);
  app.use('/api/*', csrfProtection);
  app.use('/api/*', authMiddleware);
  app.post('/api/webhooks/github-app', (c) => c.json({ status: 'ok' }, 200));
  app.get('/api/github-app/callback', (c) => c.json({ success: true }, 200));
  return app;
}

describe('GitHub App perimeter (task П3 review L4)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    // Needed for authMiddleware to reach the session check at all — without
    // it, a NOT-public path answers 403 SETUP_REQUIRED instead of 401.
    setSetting(db, 'session_secret', 'test-session-secret');
  });

  describe('POST /api/webhooks/github-app', () => {
    it('is public: no session cookie required', async () => {
      const app = makeApp(db);
      const res = await app.request('/api/webhooks/github-app', { method: 'POST' });
      expect(res.status).toBe(200);
    });

    it('is outside CSRF: no Origin/Referer header required', async () => {
      const app = makeApp(db);
      const res = await app.request('/api/webhooks/github-app', { method: 'POST' });
      expect(res.status).not.toBe(403);
      expect(res.status).toBe(200);
    });

    it('is outside the IP allowlist: passes even with an active list and no matching peer', async () => {
      // Non-empty is what actually turns the gate on — parseWhitelist([])
      // means "allow everyone", so the exclusion is only meaningfully
      // tested against a list that would otherwise reject this request.
      setSetting(db, 'panel_ip_whitelist', '203.0.113.9');
      const app = makeApp(db);
      const res = await app.request('/api/webhooks/github-app', { method: 'POST' });
      // The in-memory test transport has no real socket peer — this would
      // 403 under the ordinary whitelist path if the exclusion didn't fire.
      expect(res.status).toBe(200);
    });
  });

  describe('GET /api/github-app/callback', () => {
    it('is NOT public: 401 SESSION_EXPIRED without a session', async () => {
      const app = makeApp(db);
      const res = await app.request('/api/github-app/callback');
      expect(res.status).toBe(401);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe('SESSION_EXPIRED');
    });

    it('still enforces the IP allowlist (not exempted like the webhook)', async () => {
      setSetting(db, 'panel_ip_whitelist', '203.0.113.9');
      const app = makeApp(db);
      const res = await app.request('/api/github-app/callback');
      expect(res.status).toBe(403);
    });
  });
});
