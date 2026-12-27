import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0017 (v2-env-service-scope) adds `env_variables.service_id`
 * (nullable, null = project-wide env var shared by every service) and
 * replaces the old `UNIQUE(project_id, key)` with an expression-based
 * unique index `UNIQUE(project_id, COALESCE(service_id, ''), key)` (D-P2-6:
 * SQLite treats NULL != NULL in a UNIQUE index, so a plain composite unique
 * on a nullable service_id would let unlimited project-wide duplicates of
 * the same key slip through).
 *
 * The pre-existing unique was `idx_env_variables_project_key`, a *named
 * index* (not an inline table constraint) per migration 0000 — so dropping
 * it is a plain `DROP INDEX`, no table-rebuild needed.
 *
 * This test replays real migration history: apply everything up to and
 * including 0016 (no service_id column yet), insert a pre-existing env row
 * the way a pre-0017 deploy would have, then apply 0017 and assert the
 * required uniqueness semantics plus survival of the old row.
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
  // matches the intended "pre-migration state" semantics (see migration-0014
  // / migration-0016 tests for the full rationale).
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

describe('migration 0017: env_variables service scope', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  function setup() {
    tmpDir = prunedMigrationsFolder('0017_v2-env-service-scope');

    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    // Pre-migration state: env_variables has no service_id column yet.
    migrate(db, { migrationsFolder: tmpDir });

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

    const svcAId = randomHex(8);
    const svcBId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO services (id, project_id, server_id, name, runtime, service_name)
         VALUES (?, ?, ?, 'api', 'node', 'fd-proj-api')`,
      )
      .run(svcAId, projectId, serverId);
    sqlite
      .prepare(
        `INSERT INTO services (id, project_id, server_id, name, runtime, service_name)
         VALUES (?, ?, ?, 'worker', 'node', 'fd-proj-worker')`,
      )
      .run(svcBId, projectId, serverId);

    // Pre-existing env row, inserted before service_id existed at all.
    const preExistingId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO env_variables (id, project_id, key, encrypted_value)
         VALUES (?, ?, 'SHARED_KEY', 'enc-value')`,
      )
      .run(preExistingId, projectId);

    // Now apply the rest of history, including 0017, from the real folder.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    return { sqlite: sqlite!, db, projectId, svcAId, svcBId, preExistingId };
  }

  function insertEnv(
    sqlite: Database.Database,
    opts: { projectId: string; serviceId: string | null; key: string },
  ) {
    sqlite
      .prepare(
        `INSERT INTO env_variables (id, project_id, service_id, key, encrypted_value)
         VALUES (?, ?, ?, ?, 'enc-value')`,
      )
      .run(randomHex(8), opts.projectId, opts.serviceId, opts.key);
  }

  it('applies cleanly and preserves pre-existing rows with service_id NULL', () => {
    const { sqlite, projectId, preExistingId } = setup();
    const row = sqlite.prepare(`SELECT * FROM env_variables WHERE id = ?`).get(preExistingId) as {
      project_id: string;
      service_id: string | null;
      key: string;
    };
    expect(row.project_id).toBe(projectId);
    expect(row.service_id).toBeNull();
    expect(row.key).toBe('SHARED_KEY');
  });

  it('(a) rejects a second project-wide row with the same key (NULL service_id)', () => {
    // Pre-existing row from setup() is already (projectId, NULL, 'SHARED_KEY').
    const { sqlite, projectId } = setup();
    expect(() => insertEnv(sqlite, { projectId, serviceId: null, key: 'SHARED_KEY' })).toThrow();
  });

  it('(b) lets the same key coexist across two services and the project-wide scope', () => {
    const { sqlite, projectId, svcAId, svcBId } = setup();
    // Project-wide 'SHARED_KEY' already exists (pre-existing row from setup()).
    expect(() =>
      insertEnv(sqlite, { projectId, serviceId: svcAId, key: 'SHARED_KEY' }),
    ).not.toThrow();
    expect(() =>
      insertEnv(sqlite, { projectId, serviceId: svcBId, key: 'SHARED_KEY' }),
    ).not.toThrow();

    const rows = sqlite
      .prepare(`SELECT service_id FROM env_variables WHERE project_id = ? AND key = 'SHARED_KEY'`)
      .all(projectId) as { service_id: string | null }[];
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.service_id))).toEqual(new Set([null, svcAId, svcBId]));
  });

  it('rejects a duplicate key within the same service scope', () => {
    const { sqlite, projectId, svcAId } = setup();
    insertEnv(sqlite, { projectId, serviceId: svcAId, key: 'SVC_KEY' });
    expect(() => insertEnv(sqlite, { projectId, serviceId: svcAId, key: 'SVC_KEY' })).toThrow();
  });

  it('(d) cascades delete from services to their env rows', () => {
    const { sqlite, projectId, svcAId } = setup();
    insertEnv(sqlite, { projectId, serviceId: svcAId, key: 'SVC_ONLY_KEY' });

    sqlite.prepare(`DELETE FROM services WHERE id = ?`).run(svcAId);

    const rows = sqlite.prepare(`SELECT * FROM env_variables WHERE service_id = ?`).all(svcAId);
    expect(rows).toHaveLength(0);
  });

  it('exposes serviceId via the drizzle schema', () => {
    const { db, projectId, svcAId } = setup();
    db.insert(schema.envVariables)
      .values({ projectId, serviceId: svcAId, key: 'DRIZZLE_KEY', encryptedValue: 'enc' })
      .run();

    const rows = db
      .select()
      .from(schema.envVariables)
      .where(eq(schema.envVariables.key, 'DRIZZLE_KEY'))
      .all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.serviceId).toBe(svcAId);
  });
});
