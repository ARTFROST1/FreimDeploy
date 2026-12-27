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
 * Migration 0014 (v2-project-runtime-role) adds `app_runtime`/`role` to
 * `projects` and backfills `app_runtime` from the legacy `kind` column for
 * rows that existed before the column did. This test proves that backfill by
 * replaying real history: apply every migration EXCEPT 0014 (via a pruned
 * copy of the migrations folder — same files, same hashes, so drizzle's
 * migrator treats it as "already applied" once we later point at the full
 * folder), insert rows the way a pre-1.7 deploy would have, then apply 0014
 * and assert the backfill.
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
  // timestamp against the newest already-applied timestamp (see
  // drizzle-orm/sqlite-core/dialect.js `migrate`) — it does NOT match by
  // hash/tag. If a LATER migration (e.g. 0015) stayed in the pruned journal,
  // its timestamp would become the new "last applied" high-water mark, and a
  // second migrate() call against the full folder would then skip 0014 (its
  // timestamp is now < that high-water mark) even though 0014 was never
  // actually applied. So we must keep only entries strictly before
  // excludeTag's idx, matching the intended "pre-1.7 state" semantics.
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

describe('migration 0014: projects.app_runtime / projects.role backfill', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  it('backfills app_runtime from kind, and defaults role to web, for pre-existing rows', () => {
    tmpDir = prunedMigrationsFolder('0014_v2-project-runtime-role');

    const sqlite = new Database(':memory:');
    const db = drizzle(sqlite, { schema });

    // Pre-1.7 state: every migration up to 0013 applied, none of 0014.
    migrate(db, { migrationsFolder: tmpDir });

    const serverId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, 'srv', '127.0.0.1', 1, 'online')`,
      )
      .run(serverId);

    const nodeId = randomHex(8);
    const staticId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, kind, base_dir, service_name)
         VALUES (?, 'legacy-node', ?, 'https://github.com/x/y', 'node', '/srv/fd/legacy-node', 'fd-legacy-node')`,
      )
      .run(nodeId, serverId);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, kind, base_dir, service_name)
         VALUES (?, 'legacy-static', ?, 'https://github.com/x/z', 'static', '/srv/fd/legacy-static', 'fd-legacy-static')`,
      )
      .run(staticId, serverId);

    // Sanity: the columns genuinely don't exist yet at this point.
    const columnsBefore = sqlite.prepare(`PRAGMA table_info(projects)`).all() as { name: string }[];
    expect(columnsBefore.some((c) => c.name === 'app_runtime')).toBe(false);
    expect(columnsBefore.some((c) => c.name === 'role')).toBe(false);

    // Now apply the rest of history, including 0014, from the real folder.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    const rows = db
      .select({
        name: schema.projects.name,
        kind: schema.projects.kind,
        appRuntime: schema.projects.appRuntime,
        role: schema.projects.role,
      })
      .from(schema.projects)
      .all();

    const node = rows.find((r) => r.name === 'legacy-node')!;
    const staticRow = rows.find((r) => r.name === 'legacy-static')!;

    expect(node.appRuntime).toBe('node');
    expect(node.role).toBe('web');
    expect(staticRow.appRuntime).toBe('static');
    expect(staticRow.role).toBe('web');

    sqlite.close();
  });
});
