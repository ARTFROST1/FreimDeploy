import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  cpSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0023 (v2-backup-runs-predeploy) — stage-4 review follow-up
 * (docs/superpowers/plans/2026-08-15-backups-stage4-orchestration.md,
 * "Задача 5" §2). Adds `backup_runs.predeploy`, a real correlation column for
 * "was this run triggered by runPredeploySnapshot right before a deploy"
 * instead of stage 5 having to join `backup_runs` to `jobs.payload` by
 * approximate timestamp. Defaults to false so every pre-existing row (daily
 * scheduler runs recorded before this migration ever ran) reads as a
 * non-predeploy run, which is the correct backfill: nothing before stage-4
 * task 4 existed could have been a predeploy run.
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

/** History truncated just before `excludeTag` — reproduces "state before this migration". */
function prunedMigrationsFolder(excludeTag: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'fd-migrations-'));
  const realJournal: Journal = JSON.parse(
    readFileSync(join(REAL_MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
  );
  const excludedEntry = realJournal.entries.find((e) => e.tag === excludeTag);
  if (!excludedEntry) throw new Error(`No journal entry for tag ${excludeTag}`);
  const keptEntries = realJournal.entries.filter((e) => e.idx < excludedEntry.idx);

  mkdirSync(join(dir, 'meta'));
  for (const entry of keptEntries) {
    cpSync(join(REAL_MIGRATIONS, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`));
    const snapshotName = `${entry.tag.split('_')[0]}_snapshot.json`;
    if (existsSync(join(REAL_MIGRATIONS, 'meta', snapshotName))) {
      cpSync(join(REAL_MIGRATIONS, 'meta', snapshotName), join(dir, 'meta', snapshotName));
    }
  }
  writeFileSync(
    join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...realJournal, entries: keptEntries }, null, 2),
  );
  return dir;
}

describe('migration 0023: backup_runs.predeploy', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  function setup() {
    tmpDir = prunedMigrationsFolder('0023_v2-backup-runs-predeploy');

    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    // State before 0023: backup_runs exists (0022) but has no predeploy column.
    migrate(db, { migrationsFolder: tmpDir });

    const serverId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, 'srv', '127.0.0.1', 1, 'online')`,
      )
      .run(serverId);

    // A run recorded by the daily scheduler BEFORE this migration ever ran —
    // no predeploy column exists yet to set.
    const preExistingId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok)
         VALUES (?, ?, NULL, 'platform', 'platform', '2026-08-15T00:00:00Z', 1)`,
      )
      .run(preExistingId, serverId);

    // Now apply the full history, including 0023.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    return { sqlite: sqlite!, db, serverId, preExistingId };
  }

  it('applies cleanly and is idempotent', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('backfills a pre-existing row as predeploy=false, not NULL', () => {
    const { sqlite, preExistingId } = setup();
    const row = sqlite
      .prepare(`SELECT predeploy FROM backup_runs WHERE id = ?`)
      .get(preExistingId) as { predeploy: number | null };
    expect(row.predeploy).toBe(0);
  });

  it('a new row defaults predeploy to false when omitted', () => {
    const { sqlite, serverId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok)
         VALUES (?, ?, NULL, 'platform', 'platform', '2026-08-15T01:00:00Z', 1)`,
      )
      .run(id, serverId);
    const row = sqlite.prepare(`SELECT predeploy FROM backup_runs WHERE id = ?`).get(id) as {
      predeploy: number;
    };
    expect(row.predeploy).toBe(0);
  });

  it('a predeploy run stores predeploy=true explicitly', () => {
    const { sqlite, serverId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO backup_runs (id, server_id, project_id, scope, instance, started_at, ok, predeploy)
         VALUES (?, ?, NULL, 'sites', 'sites', '2026-08-15T02:00:00Z', 1, 1)`,
      )
      .run(id, serverId);
    const row = sqlite.prepare(`SELECT predeploy FROM backup_runs WHERE id = ?`).get(id) as {
      predeploy: number;
    };
    expect(row.predeploy).toBe(1);
  });

  it('exposed via the drizzle schema as a boolean', () => {
    const { db, serverId } = setup();
    db.insert(schema.backupRuns)
      .values({
        serverId,
        scope: 'sites',
        instance: 'sites',
        startedAt: '2026-08-15T03:00:00Z',
        ok: true,
        predeploy: true,
      })
      .run();

    const rows = db.select().from(schema.backupRuns).all();
    const predeployRun = rows.find((r) => r.startedAt === '2026-08-15T03:00:00Z');
    expect(predeployRun?.predeploy).toBe(true);
  });

  it('a row inserted via drizzle with no explicit predeploy defaults to false', () => {
    const { db, serverId } = setup();
    db.insert(schema.backupRuns)
      .values({
        serverId,
        scope: 'platform',
        instance: 'platform',
        startedAt: '2026-08-15T04:00:00Z',
        ok: true,
      })
      .run();

    const rows = db.select().from(schema.backupRuns).all();
    const run = rows.find((r) => r.startedAt === '2026-08-15T04:00:00Z');
    expect(run?.predeploy).toBe(false);
  });
});
