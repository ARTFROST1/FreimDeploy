import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createBackupsRouter } from '../backups.js';
import { setEncryptedSetting } from '../../services/settings-service.js';
import { repoPasswordSettingKey } from '../../services/backup-provision.js';
import { DEFAULT_RETENTION } from '../../services/backup-retention.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

/**
 * Stage 5, task 3 (docs/superpowers/plans/2026-08-15-backups-stage5-retention.md):
 * GET /policy, POST /servers/:id/prune.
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

function makeApp(db: DbClient, runtime: ReturnType<typeof fakeRuntime>) {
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
  app.route('/api/backups', createBackupsRouter(runtime as never));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(db: DbClient, id: string, isLocal = false): void {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal }).run();
}

function configureBackup(db: DbClient, serverId: string): void {
  setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-password');
}

let db: DbClient;
let runtime: ReturnType<typeof fakeRuntime>;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  db = makeDb();
  runtime = fakeRuntime();
  app = makeApp(db, runtime);
});

describe('GET /api/backups/policy', () => {
  it('returns the default GFS retention policy (single source of truth: DEFAULT_RETENTION)', async () => {
    const res = await app.request('/api/backups/policy');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: unknown };
    expect(body.success).toBe(true);
    expect(body.data).toEqual(DEFAULT_RETENTION);
    expect(body.data).toEqual({
      keepDaily: 10,
      keepMonthly: 6,
      keepYearly: 2,
      predeployKeepDays: 21,
      keepLast: 3,
    });
  });
});

describe('POST /api/backups/servers/:id/prune', () => {
  it('404s for an unknown server', async () => {
    const res = await app.request('/api/backups/servers/nope/prune', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  it('400s when backup was never configured for the server (no repo password)', async () => {
    seedServer(db, 'srv1', false);
    const res = await app.request('/api/backups/servers/srv1/prune', { method: 'POST' });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('NOT_CONFIGURED');
  });

  it('runs (does not throw) and reports the instance for a server configured with a repo password but no S3 creds', async () => {
    // No S3 creds stored: runPrune's own "not configured" path fires before
    // it ever touches restic (backup-prune.ts), so this is deterministic
    // without a real restic binary on the test machine.
    seedServer(db, 'srv1', false);
    configureBackup(db, 'srv1');

    const res = await app.request('/api/backups/servers/srv1/prune', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: {
        results: Array<{ instance: string; ok: boolean; refused: boolean; error: string | null }>;
      };
    };
    expect(body.success).toBe(true);
    expect(body.data.results).toHaveLength(1);
    expect(body.data.results[0]!.instance).toBe('sites');
    expect(body.data.results[0]!.ok).toBe(false);
    expect(body.data.results[0]!.refused).toBe(false);
    expect(body.data.results[0]!.error).toMatch(/repo password or S3 creds/);
  });

  /**
   * Локальный сервер = ДВА прохода prune, по одному на слой (аудит слоёв
   * 2026-08-17). Прежний «один проход по главному слою» после фикса BKP-F12
   * означал бы, что слой sites на хосте панели не чистится никогда.
   */
  it('прогоняет prune по КАЖДОМУ слою локального сервера', async () => {
    seedServer(db, 'srv1', true);
    configureBackup(db, 'srv1');

    const res = await app.request('/api/backups/servers/srv1/prune', { method: 'POST' });
    const body = (await res.json()) as { data: { results: Array<{ instance: string }> } };
    expect(body.data.results.map((r) => r.instance)).toEqual(['platform', 'sites']);
  });
});
