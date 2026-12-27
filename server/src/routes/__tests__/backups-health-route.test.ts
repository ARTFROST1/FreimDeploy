import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, backupRuns, restoreDrills } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createBackupsRouter } from '../backups.js';
import { setEncryptedSetting } from '../../services/settings-service.js';
import { repoPasswordSettingKey } from '../../services/backup-provision.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

/**
 * Stage 6, task 1 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
 * POST /health-token, GET /health.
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

function addRun(
  db: DbClient,
  opts: {
    serverId: string;
    instance: 'platform' | 'sites';
    startedAt: string;
    finishedAt?: string | null;
    ok: boolean;
    bytesAdded?: number | null;
  },
): void {
  db.insert(backupRuns)
    .values({
      serverId: opts.serverId,
      scope: opts.instance,
      instance: opts.instance,
      startedAt: opts.startedAt,
      finishedAt: opts.finishedAt ?? null,
      ok: opts.ok,
      bytesAdded: opts.bytesAdded ?? null,
    })
    .run();
}

function addDrill(db: DbClient, opts: { target: string; runAt: string; ok: boolean }): void {
  db.insert(restoreDrills).values({ target: opts.target, runAt: opts.runAt, ok: opts.ok }).run();
}

let db: DbClient;
let runtime: ReturnType<typeof fakeRuntime>;
let app: ReturnType<typeof makeApp>;

beforeEach(() => {
  db = makeDb();
  runtime = fakeRuntime();
  app = makeApp(db, runtime);
});

async function issueToken(): Promise<string> {
  const res = await app.request('/api/backups/health-token', { method: 'POST' });
  const body = (await res.json()) as { data: { token: string } };
  return body.data.token;
}

describe('POST /api/backups/health-token', () => {
  it('returns a fresh token', async () => {
    const res = await app.request('/api/backups/health-token', { method: 'POST' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: { token: string } };
    expect(body.success).toBe(true);
    expect(typeof body.data.token).toBe('string');
    expect(body.data.token.length).toBeGreaterThan(20);
  });

  it('regenerating invalidates the previous token', async () => {
    const first = await issueToken();
    const second = await issueToken();
    expect(second).not.toBe(first);

    const withOld = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': first },
    });
    expect(withOld.status).toBe(401);

    const withNew = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': second },
    });
    expect(withNew.status).toBe(200);
  });
});

describe('GET /api/backups/health — auth', () => {
  it('503s with NOT_CONFIGURED when no token has ever been issued', async () => {
    const res = await app.request('/api/backups/health');
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('NOT_CONFIGURED');
  });

  it('401s with no token once one is configured', async () => {
    await issueToken();
    const res = await app.request('/api/backups/health');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('UNAUTHORIZED');
  });

  it('401s with a wrong token', async () => {
    await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': 'not-the-real-token' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts the token via X-Backup-Health-Token', async () => {
    const token = await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    expect(res.status).toBe(200);
  });

  it('accepts the token via Authorization: Bearer', async () => {
    const token = await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
  });

  it('does not echo the token anywhere in the response body', async () => {
    const token = await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const text = await res.text();
    expect(text.includes(token)).toBe(false);
  });
});

describe('GET /api/backups/health — payload shape', () => {
  it('returns {ok:true, alerts:[], generatedAt} with no configured servers', async () => {
    const token = await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as { ok: boolean; alerts: unknown[]; generatedAt: string };
    expect(body.ok).toBe(true);
    expect(body.alerts).toEqual([]);
    expect(typeof body.generatedAt).toBe('string');
    expect(new Date(body.generatedAt).toISOString()).toBe(body.generatedAt);
  });

  it('ignores an unconfigured server entirely (no alert, healthy or not)', async () => {
    seedServer(db, 'srv-unconfigured', false);
    const token = await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as { ok: boolean; alerts: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.alerts).toEqual([]);
  });

  it('flags a configured server with zero backup_runs as metrics_absent', async () => {
    seedServer(db, 'srv1', true);
    configureBackup(db, 'srv1');
    const token = await issueToken();

    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as {
      ok: boolean;
      alerts: Array<{ kind: string; serverId: string }>;
    };
    expect(body.ok).toBe(false);
    // Локальный сервер = два слоя, у обоих нет серии → два алерта (аудит
    // слоёв 2026-08-17): один сводный «на сервер» прятал бы мёртвый слой.
    expect(body.alerts).toEqual([
      { kind: 'metrics_absent', serverId: 'srv1', instance: 'platform' },
      { kind: 'metrics_absent', serverId: 'srv1', instance: 'sites' },
    ]);
  });

  it('a server with a fresh successful run and no drill history is only drill-stale', async () => {
    // Удалённый сервер: один слой (sites). Локальный несёт два, и «нет drill»
    // дал бы ДВА алерта — по одному на слой (аудит слоёв 2026-08-17).
    seedServer(db, 'srv1', false);
    configureBackup(db, 'srv1');
    const recent = new Date(Date.now() - 60_000).toISOString();
    addRun(db, {
      serverId: 'srv1',
      instance: 'sites',
      startedAt: recent,
      finishedAt: recent,
      ok: true,
      bytesAdded: 1000,
    });
    const token = await issueToken();

    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as {
      ok: boolean;
      alerts: Array<{ kind: string; serverId: string }>;
    };
    expect(body.ok).toBe(false);
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]).toMatchObject({ kind: 'restore_drill_stale', serverId: 'srv1' });
  });

  it('a server with a fresh run and a fresh drill is fully healthy', async () => {
    // Удалённый (один слой): здоровье локального = оба слоя, это отдельный
    // сценарий в backup-scheduler.test.ts.
    seedServer(db, 'srv1', false);
    configureBackup(db, 'srv1');
    const recent = new Date(Date.now() - 60_000).toISOString();
    addRun(db, {
      serverId: 'srv1',
      instance: 'sites',
      startedAt: recent,
      finishedAt: recent,
      ok: true,
      bytesAdded: 1000,
    });
    addDrill(db, { target: 'srv1', runAt: recent, ok: true });
    const token = await issueToken();

    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as { ok: boolean; alerts: unknown[] };
    expect(body.ok).toBe(true);
    expect(body.alerts).toEqual([]);
  });

  it('a sites-scope server looks up its drill by serverId, not "platform"', async () => {
    seedServer(db, 'srv2', false);
    configureBackup(db, 'srv2');
    const recent = new Date(Date.now() - 60_000).toISOString();
    addRun(db, {
      serverId: 'srv2',
      instance: 'sites',
      startedAt: recent,
      finishedAt: recent,
      ok: true,
      bytesAdded: 1000,
    });
    // Wrong target ('platform') must NOT satisfy this server's drill freshness.
    addDrill(db, { target: 'platform', runAt: recent, ok: true });
    const token = await issueToken();

    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as { alerts: Array<{ kind: string }> };
    expect(body.alerts).toHaveLength(1);
    expect(body.alerts[0]).toMatchObject({ kind: 'restore_drill_stale' });

    addDrill(db, { target: 'srv2', runAt: recent, ok: true });
    const res2 = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body2 = (await res2.json()) as { ok: boolean };
    expect(body2.ok).toBe(true);
  });

  // Stage 6 task 1 review carry-over: aggregateBackupHealthInput's
  // avgSizeBytes14d must exclude the MOST RECENT successful run from its own
  // average (backup-health.ts:178-184 — `okRuns.slice(1)`), otherwise a real
  // shrink gets dampened by comparing a run against an average that already
  // contains it. This was never exercised by a test — aggregateBackupHealthInput
  // is DB-reading and this route is its only caller (see backup-health.ts's
  // own module doc), so this is the one place that can catch a regression.
  it('excludes the latest successful run from its own 14d average (2+ successful runs)', async () => {
    seedServer(db, 'srv1', false);
    configureBackup(db, 'srv1');
    const older = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    const recent = new Date(Date.now() - 60_000).toISOString();
    // Older run: 1000 bytes — establishes the average IF (and only if) the
    // latest run is excluded from it.
    addRun(db, {
      serverId: 'srv1',
      instance: 'sites',
      startedAt: older,
      finishedAt: older,
      ok: true,
      bytesAdded: 1000,
    });
    // Latest run: 750 bytes = a real 25% shrink relative to the older run
    // alone (ratio 0.75 < 0.8 threshold). If the latest run were wrongly
    // included in its own average — avg=(1000+750)/2=875, ratio=750/875≈0.857
    // — the shrink would be masked and no alert would fire.
    addRun(db, {
      serverId: 'srv1',
      instance: 'sites',
      startedAt: recent,
      finishedAt: recent,
      ok: true,
      bytesAdded: 750,
    });
    addDrill(db, { target: 'srv1', runAt: recent, ok: true });
    const token = await issueToken();

    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as {
      ok: boolean;
      alerts: Array<{ kind: string; serverId: string; ratio?: number }>;
    };
    expect(body.ok).toBe(false);
    expect(body.alerts).toEqual([
      { kind: 'backup_shrank', serverId: 'srv1', instance: 'sites', ratio: 0.75 },
    ]);
  });

  it('multiple servers are reported independently', async () => {
    seedServer(db, 'healthy', false);
    configureBackup(db, 'healthy');
    const recent = new Date(Date.now() - 60_000).toISOString();
    addRun(db, {
      serverId: 'healthy',
      instance: 'sites',
      startedAt: recent,
      finishedAt: recent,
      ok: true,
      bytesAdded: 1000,
    });
    addDrill(db, { target: 'healthy', runAt: recent, ok: true });

    seedServer(db, 'silent', false);
    configureBackup(db, 'silent');

    const token = await issueToken();
    const res = await app.request('/api/backups/health', {
      headers: { 'X-Backup-Health-Token': token },
    });
    const body = (await res.json()) as {
      ok: boolean;
      alerts: Array<{ kind: string; serverId: string }>;
    };
    expect(body.ok).toBe(false);
    expect(body.alerts).toEqual([
      { kind: 'metrics_absent', serverId: 'silent', instance: 'sites' },
    ]);
  });
});

/**
 * Stage 7, task 2 (docs/superpowers/plans/2026-08-16-backups-stage7-ui.md):
 * GET /health/summary — the SAME evaluateBackupHealth verdict as GET /health,
 * but for the SPA: behind the normal admin session (the path is NOT in
 * middleware/auth.ts's PUBLIC_PATHS exact-match set — verified there), no
 * watchdog token, and wrapped in the internal {success,data} envelope.
 * GET /health's own unwrapped contract belongs to the external watchdog and
 * must not change.
 */
describe('GET /api/backups/health/summary', () => {
  it('works without any watchdog token and wraps the payload in the API envelope', async () => {
    const res = await app.request('/api/backups/health/summary');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      data: { ok: boolean; alerts: unknown[]; generatedAt: string };
    };
    expect(body.success).toBe(true);
    expect(body.data.ok).toBe(true);
    expect(body.data.alerts).toEqual([]);
    expect(new Date(body.data.generatedAt).toISOString()).toBe(body.data.generatedAt);
  });

  it('reports the same alerts GET /health would', async () => {
    seedServer(db, 'srv1', true);
    configureBackup(db, 'srv1');

    const res = await app.request('/api/backups/health/summary');
    const body = (await res.json()) as {
      data: { ok: boolean; alerts: Array<{ kind: string; serverId: string }> };
    };
    expect(body.data.ok).toBe(false);
    expect(body.data.alerts).toEqual([
      { kind: 'metrics_absent', serverId: 'srv1', instance: 'platform' },
      { kind: 'metrics_absent', serverId: 'srv1', instance: 'sites' },
    ]);
  });
});
