import { describe, it, expect, afterEach } from 'vitest';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0022 (v2-backup-runs) — stage 4 of the backups subsystem
 * (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md, task 1).
 *
 * Adds `backup_runs` (one row per `restic backup --json` run collected by the
 * stage-4 orchestrator) and `restore_drills` (populated starting stage 6, but
 * the table is created now so stage 6 doesn't need its own migration). Also
 * extends `jobs.type` with `'backup'` — a TS-level enum only: the underlying
 * `jobs.type` column has always been plain `text NOT NULL` with no CHECK
 * constraint (confirmed by reading migrations/0003_v2-new-tables.sql, the
 * migration that created `jobs`, and by grepping every migration for
 * `cleanup` — the enum value added earlier with no accompanying migration).
 * So this test proves `backup` is accepted without any DDL for it.
 */
const REAL_MIGRATIONS = resolve(import.meta.dirname, '..', 'migrations');

describe('migration 0022: backup_runs, restore_drills, jobs.type=backup', () => {
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
  });

  function setup() {
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    const serverId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, 'srv', '127.0.0.1', 1, 'online')`,
      )
      .run(serverId);

    const projectId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, kind, base_dir, service_name)
         VALUES (?, 'proj', ?, 'https://github.com/x/y', 'node', '/srv/fd/proj', 'fd-proj')`,
      )
      .run(projectId, serverId);

    return { sqlite: sqlite!, db, serverId, projectId };
  }

  it('applies cleanly on an empty database', () => {
    expect(() => setup()).not.toThrow();
  });

  it('is idempotent: re-running the full migration history is a no-op', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('inserts a platform-scope backup_runs row with no project (snapshot of the panel host)', () => {
    const { sqlite, serverId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs
           (id, server_id, project_id, scope, instance, started_at, finished_at, ok, exit_code, snapshot_id, bytes_added, files_new, files_changed)
         VALUES (?, ?, NULL, 'platform', 'platform', '2026-08-15T00:00:00Z', '2026-08-15T00:01:00Z', 1, 0, 'abc123', 1024, 5, 2)`,
      )
      .run(id, serverId);

    const row = sqlite.prepare(`SELECT * FROM backup_runs WHERE id = ?`).get(id) as {
      project_id: string | null;
      scope: string;
      ok: number;
    };
    expect(row.project_id).toBeNull();
    expect(row.scope).toBe('platform');
    expect(row.ok).toBe(1);
  });

  it('inserts a sites-scope backup_runs row tied to a project', () => {
    const { sqlite, serverId, projectId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok)
         VALUES (?, ?, ?, 'sites', 'proj', '2026-08-15T00:00:00Z', 0)`,
      )
      .run(id, serverId, projectId);

    const row = sqlite.prepare(`SELECT * FROM backup_runs WHERE id = ?`).get(id) as {
      project_id: string;
      scope: string;
      ok: number;
      finished_at: string | null;
    };
    expect(row.project_id).toBe(projectId);
    expect(row.scope).toBe('sites');
    expect(row.ok).toBe(0);
    expect(row.finished_at).toBeNull();
  });

  it('records a failed run with an error and no snapshot id', () => {
    const { sqlite, serverId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok, exit_code, error)
         VALUES (?, ?, NULL, 'platform', 'platform', '2026-08-15T00:00:00Z', 0, 1, 'ssh: connection refused')`,
      )
      .run(id, serverId);

    const row = sqlite.prepare(`SELECT * FROM backup_runs WHERE id = ?`).get(id) as {
      ok: number;
      snapshot_id: string | null;
      error: string;
    };
    expect(row.ok).toBe(0);
    expect(row.snapshot_id).toBeNull();
    expect(row.error).toBe('ssh: connection refused');
  });

  it('cascades delete from servers to backup_runs', () => {
    const { sqlite } = setup();
    // A second, project-less server: deleting the server from the first
    // fixture would also have to cascade through `projects` (which has no
    // ON DELETE on servers), so this isolates the backup_runs FK itself.
    const bareServerId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, 'srv2', '127.0.0.2', 0, 'online')`,
      )
      .run(bareServerId);

    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok)
         VALUES (?, ?, NULL, 'platform', 'platform', '2026-08-15T00:00:00Z', 1)`,
      )
      .run(id, bareServerId);

    sqlite.prepare(`DELETE FROM servers WHERE id = ?`).run(bareServerId);

    expect(sqlite.prepare(`SELECT * FROM backup_runs WHERE id = ?`).get(id)).toBeUndefined();
  });

  it('cascades delete from projects to backup_runs', () => {
    const { sqlite, serverId, projectId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok)
         VALUES (?, ?, ?, 'sites', 'proj', '2026-08-15T00:00:00Z', 1)`,
      )
      .run(id, serverId, projectId);

    sqlite.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);

    expect(sqlite.prepare(`SELECT * FROM backup_runs WHERE id = ?`).get(id)).toBeUndefined();
  });

  it('inserts a restore_drills row', () => {
    const { sqlite } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO restore_drills (id, target, run_at, snapshot_id, ok, rto_seconds, stage_failed, details)
         VALUES (?, 'platform', '2026-08-15T03:00:00Z', 'abc123', 1, 42, NULL, NULL)`,
      )
      .run(id);

    const row = sqlite.prepare(`SELECT * FROM restore_drills WHERE id = ?`).get(id) as {
      ok: number;
      rto_seconds: number;
      stage_failed: string | null;
    };
    expect(row.ok).toBe(1);
    expect(row.rto_seconds).toBe(42);
    expect(row.stage_failed).toBeNull();
  });

  it('records a failed restore drill with a failed stage', () => {
    const { sqlite } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO restore_drills (id, target, run_at, ok, stage_failed, details)
         VALUES (?, 'proj-x', '2026-08-15T03:00:00Z', 0, 'sha256_mismatch', 'expected abc got def')`,
      )
      .run(id);

    const row = sqlite.prepare(`SELECT * FROM restore_drills WHERE id = ?`).get(id) as {
      ok: number;
      stage_failed: string;
    };
    expect(row.ok).toBe(0);
    expect(row.stage_failed).toBe('sha256_mismatch');
  });

  it('exposes backup_runs via the drizzle schema', () => {
    const { db, serverId, projectId } = setup();
    db.insert(schema.backupRuns)
      .values({
        serverId,
        projectId,
        scope: 'sites',
        instance: 'proj',
        startedAt: '2026-08-15T00:00:00Z',
        ok: true,
      })
      .run();

    const rows = db.select().from(schema.backupRuns).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    expect(rows[0]!.scope).toBe('sites');
  });

  it('exposes restore_drills via the drizzle schema', () => {
    const { db } = setup();
    db.insert(schema.restoreDrills)
      .values({ target: 'platform', runAt: '2026-08-15T03:00:00Z', ok: true })
      .run();

    const rows = db.select().from(schema.restoreDrills).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
  });

  it('accepts jobs.type = backup', () => {
    const { db, serverId } = setup();
    db.insert(schema.jobs).values({ type: 'backup', serverId, payload: '{}' }).run();

    const rows = db.select().from(schema.jobs).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe('backup');
  });
});
