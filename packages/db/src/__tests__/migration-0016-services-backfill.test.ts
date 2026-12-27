import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0016 (v2-services-backfill) inserts exactly one `services` row
 * (name='app') per pre-existing `projects` row (spec §4.4), so legacy
 * (pre-multiservice) projects keep deploying identically once the pipeline
 * reads from `services` instead of `projects` (Phase 2 hard invariant:
 * serviceName stays `fd-<project>`, NOT `fd-<project>-app`).
 *
 * This test replays real migration history: apply everything up to and
 * including 0015 (services table exists, backfill doesn't), insert project
 * rows the way pre-multiservice deploys would have, then apply 0016 and
 * assert the backfilled row per project kind/runtime combination. It also
 * proves idempotence: re-running the migration's INSERT body directly must
 * not duplicate rows (the WHERE NOT EXISTS guard).
 */
const REAL_MIGRATIONS = resolve(import.meta.dirname, '..', 'migrations');

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}
interface Journal {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

function prunedMigrationsFolder(excludeTag: string): string {
  // Truncate at excludeTag, not just filter it out: drizzle's sqlite migrator
  // decides what to apply purely by comparing each journal entry's `when`
  // timestamp against the newest already-applied timestamp — it does NOT
  // match by hash/tag. Keeping only entries strictly before excludeTag's idx
  // matches the intended "pre-backfill state" semantics (see migration-0014
  // test for the full rationale).
  const dir = mkdtempSync(join(tmpdir(), 'fd-migrations-'));
  const realJournal: Journal = JSON.parse(
    readFileSync(join(REAL_MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
  );
  const excludedEntry = realJournal.entries.find((e) => e.tag === excludeTag);
  if (!excludedEntry) throw new Error(`No journal entry for tag ${excludeTag}`);
  const keptEntries = realJournal.entries.filter((e) => e.idx < excludedEntry.idx);
  const keptTags = new Set(keptEntries.map((e) => e.tag));

  mkdirSync(join(dir, 'meta'));
  for (const tag of keptTags) {
    cpSync(join(REAL_MIGRATIONS, `${tag}.sql`), join(dir, `${tag}.sql`));
    const snapshotName = `${tag.split('_')[0]}_snapshot.json`;
    cpSync(join(REAL_MIGRATIONS, 'meta', snapshotName), join(dir, 'meta', snapshotName));
  }
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...realJournal, entries: keptEntries }, null, 2),
  );
  return dir;
}

describe('migration 0016: services backfill', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it('backfills exactly one app service per existing project, preserving legacy identity', () => {
    tmpDir = prunedMigrationsFolder('0016_v2-services-backfill');

    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    // Pre-backfill state: services table exists (0015), no backfill rows yet.
    migrate(db, { migrationsFolder: tmpDir });

    const serverId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, 'srv', '127.0.0.1', 1, 'online')`,
      )
      .run(serverId);

    const nodeId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, kind, base_dir, service_name, port, app_runtime, role)
         VALUES (?, 'legacy-node', ?, 'https://github.com/x/y', 'node', '/srv/fd/legacy-node', 'fd-legacy-node', 4301, NULL, 'web')`,
      )
      .run(nodeId, serverId);

    const staticId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, kind, base_dir, service_name, port, app_runtime, role)
         VALUES (?, 'legacy-static', ?, 'https://github.com/x/z', 'static', '/srv/fd/legacy-static', 'fd-legacy-static', NULL, NULL, 'web')`,
      )
      .run(staticId, serverId);

    const workerId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, kind, base_dir, service_name, port, app_runtime, role)
         VALUES (?, 'legacy-worker', ?, 'https://github.com/x/w', 'node', '/srv/fd/legacy-worker', 'fd-legacy-worker', NULL, 'python', 'worker')`,
      )
      .run(workerId, serverId);

    // Now apply the rest of history, including 0016, from the real folder.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    const services = db.select().from(schema.services).all();
    expect(services).toHaveLength(3);

    const node = services.find((s) => s.projectId === nodeId)!;
    expect(node.name).toBe('app');
    expect(node.runtime).toBe('node');
    expect(node.role).toBe('web');
    expect(node.port).toBe(4301);
    expect(node.serviceName).toBe('fd-legacy-node');
    expect(node.serverId).toBe(serverId);
    expect(node.install).toBe('auto');
    expect(node.healthcheckPath).toBe('/');

    const staticSvc = services.find((s) => s.projectId === staticId)!;
    expect(staticSvc.name).toBe('app');
    expect(staticSvc.runtime).toBe('static');
    expect(staticSvc.role).toBe('web');
    expect(staticSvc.port).toBeNull();
    expect(staticSvc.serviceName).toBe('fd-legacy-static');

    const worker = services.find((s) => s.projectId === workerId)!;
    expect(worker.name).toBe('app');
    expect(worker.runtime).toBe('python');
    expect(worker.role).toBe('worker');
    expect(worker.port).toBeNull();
    expect(worker.serviceName).toBe('fd-legacy-worker');

    // Idempotence: re-running the migration's INSERT body must not duplicate rows.
    const migrationSql = readFileSync(
      join(REAL_MIGRATIONS, '0016_v2-services-backfill.sql'),
      'utf8',
    );
    sqlite.exec(migrationSql);

    const servicesAfterRerun = db.select().from(schema.services).all();
    expect(servicesAfterRerun).toHaveLength(3);
  });
});
