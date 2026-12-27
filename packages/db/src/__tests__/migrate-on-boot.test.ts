import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDb, runMigrations } from '../client';

// The installer never ran migrations, so a fresh install opened an empty,
// unusable DB. runMigrations on boot must bring an empty DB fully up to date.
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-migrate-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function tableNames(path: string): string[] {
  const raw = new Database(path, { readonly: true });
  const rows = raw
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  raw.close();
  return rows.map((r) => r.name).sort();
}

describe('runMigrations (fresh install)', () => {
  it('builds the full schema on an empty database', () => {
    const dbPath = join(tmp, 'fresh.db');
    const { db, sqlite } = createDb(dbPath); // empty, unmigrated
    runMigrations(db);
    sqlite.close();

    const names = tableNames(dbPath);
    // A representative slice of the app schema must now exist.
    for (const t of ['projects', 'servers', 'deployments', 'sessions', 'settings', 'jobs']) {
      expect(names).toContain(t);
    }
  });

  it('is idempotent — running twice is a no-op, no throw', () => {
    const dbPath = join(tmp, 'twice.db');
    const { db, sqlite } = createDb(dbPath);
    runMigrations(db);
    expect(() => runMigrations(db)).not.toThrow();
    sqlite.close();
    expect(tableNames(dbPath)).toContain('sessions');
  });
});
