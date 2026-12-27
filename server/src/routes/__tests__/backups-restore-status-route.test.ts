import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { createBackupsRouter } from '../backups.js';
import { setSetting, getSetting } from '../../services/settings-service.js';
import { LAST_RESTORE_FAILURE_KEY } from '../../lib/restore-report.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

/**
 * Stage 7, task 2 (docs/superpowers/plans/2026-08-16-backups-stage7-ui.md):
 * GET /restore/status + POST /restore/status/dismiss — the read/clear side of
 * `recordRestoreFailure` (server/src/lib/restore-report.ts), closing the
 * ROADMAP §6.5 debt "last_restore_failure пишется, но нигде не показывается".
 *
 * The harness mounts the router directly (no authMiddleware), same as the
 * sibling route tests: session auth is applied at app level in index.ts and
 * covered by auth.integration.test.ts. Neither path here is in
 * middleware/auth.ts's PUBLIC_PATHS exact-match set, so both sit behind the
 * admin session in production.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function fakeRuntime() {
  return {
    controller: { wake: vi.fn() },
    bus: { subscribe: () => () => {}, emit: () => {} },
    deps: {},
  };
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/backups', createBackupsRouter(fakeRuntime() as never));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

let db: DbClient;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  db = makeDb();
  app = makeApp(db);
});

describe('GET /api/backups/restore/status', () => {
  it('returns lastFailure: null when nothing was ever recorded', async () => {
    const res = await app.request('/api/backups/restore/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { lastFailure: unknown } };
    expect(body.success).toBe(true);
    expect(body.data.lastFailure).toBeNull();
  });

  it('returns the recorded failure verbatim', async () => {
    const failure = {
      at: '2026-08-16T03:14:00.000Z',
      key: 'fd-backup-2026-08-15.db.enc',
      reason: 'migration failed on restored data',
    };
    setSetting(db, LAST_RESTORE_FAILURE_KEY, JSON.stringify(failure));

    const res = await app.request('/api/backups/restore/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { lastFailure: { at: string; key: string; reason: string } };
    };
    expect(body.data.lastFailure).toEqual(failure);
  });

  it('treats corrupt JSON as null rather than 500ing', async () => {
    setSetting(db, LAST_RESTORE_FAILURE_KEY, 'not json {');
    const res = await app.request('/api/backups/restore/status');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { lastFailure: unknown } };
    expect(body.data.lastFailure).toBeNull();
  });
});

describe('POST /api/backups/restore/status/dismiss', () => {
  it('clears the recorded failure so the next GET reads null', async () => {
    setSetting(
      db,
      LAST_RESTORE_FAILURE_KEY,
      JSON.stringify({ at: '2026-08-16T03:14:00.000Z', key: 'k', reason: 'r' }),
    );

    const res = await app.request('/api/backups/restore/status/dismiss', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { dismissed: boolean } };
    expect(body.success).toBe(true);
    expect(body.data.dismissed).toBe(true);

    expect(getSetting(db, LAST_RESTORE_FAILURE_KEY)).toBeNull();
    const after = await app.request('/api/backups/restore/status');
    const afterBody = (await after.json()) as { data: { lastFailure: unknown } };
    expect(afterBody.data.lastFailure).toBeNull();
  });

  it('is idempotent when there is nothing to dismiss', async () => {
    const res = await app.request('/api/backups/restore/status/dismiss', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { dismissed: boolean } };
    expect(body.success).toBe(true);
    expect(body.data.dismissed).toBe(true);
  });
});
