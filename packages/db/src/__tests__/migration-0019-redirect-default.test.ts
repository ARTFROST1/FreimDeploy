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
import { DEFAULT_REDIRECT_STATUS } from '@fd/shared';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0019 (v2-redirect-default-307) — QA F-43.
 *
 * `domains.redirect_status` defaulted to 308, i.e. **permanent**. That default
 * is not idle: a domain that serves the site still carries a status, and it is
 * exactly the value the panel pre-selects the moment the owner turns that
 * domain into a redirect. A permanent redirect is cached by the browser, so the
 * first wrong one made while connecting a domain is burned in and the panel
 * looks like it stopped applying changes.
 *
 * SQLite cannot alter a column default, so this is a table rebuild. Two things
 * have to be true afterwards and both are checked here: the new default is 307,
 * and the owner's DELIBERATE permanent choices on rows that actually redirect
 * survive untouched — only the meaningless leftover 308 on non-redirecting rows
 * is rewritten.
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

/**
 * History truncated just before `excludeTag`. Drizzle's sqlite migrator decides
 * what to apply by comparing journal timestamps with the newest applied one, so
 * truncating (not filtering) is what reproduces "the state before this
 * migration". Snapshots are drizzle-kit's own bookkeeping and are copied only
 * when present — recent migrations ship without one.
 */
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

describe('migration 0019: умолчание редиректа — 307', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  function setup() {
    tmpDir = prunedMigrationsFolder('0019_v2-redirect-default-307');

    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    // Состояние до миграции: redirect_status по умолчанию 308.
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

    // Строка без редиректа: 308 в ней достался от старого умолчания.
    const servingId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO domains (id, project_id, domain, is_primary) VALUES (?, ?, 'example.com', 1)`,
      )
      .run(servingId, projectId);

    // Строка с редиректом и осознанно выбранным постоянным кодом.
    const permanentId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO domains (id, project_id, domain, redirect_to, redirect_status)
         VALUES (?, ?, 'old.example.com', 'example.com', 308)`,
      )
      .run(permanentId, projectId);

    // И строка с уже временным кодом — чтобы видеть, что её не трогают тоже.
    const temporaryId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO domains (id, project_id, domain, redirect_to, redirect_status)
         VALUES (?, ?, 'tmp.example.com', 'example.com', 302)`,
      )
      .run(temporaryId, projectId);

    const before = sqlite
      .prepare(`SELECT redirect_status FROM domains WHERE id = ?`)
      .get(servingId);
    expect(before).toEqual({ redirect_status: 308 });

    // Дальше — вся история, включая 0019.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    return { sqlite: sqlite!, db, projectId, servingId, permanentId, temporaryId };
  }

  function statusOf(handle: Database.Database, id: string): number {
    const row = handle.prepare(`SELECT redirect_status FROM domains WHERE id = ?`).get(id) as {
      redirect_status: number;
    };
    return row.redirect_status;
  }

  it('новая строка получает 307, а не 308', () => {
    const { sqlite, projectId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(`INSERT INTO domains (id, project_id, domain) VALUES (?, ?, 'fresh.example.com')`)
      .run(id, projectId);
    expect(statusOf(sqlite, id)).toBe(307);
  });

  it('умолчание совпадает с DEFAULT_REDIRECT_STATUS из @fd/shared', () => {
    const { sqlite, projectId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(`INSERT INTO domains (id, project_id, domain) VALUES (?, ?, 'shared.example.com')`)
      .run(id, projectId);
    expect(statusOf(sqlite, id)).toBe(DEFAULT_REDIRECT_STATUS);
  });

  it('вставка через drizzle-схему тоже даёт 307', () => {
    const { sqlite, db, projectId } = setup();
    db.insert(schema.domains).values({ projectId, domain: 'drizzle.example.com' }).run();
    const row = sqlite
      .prepare(`SELECT redirect_status FROM domains WHERE domain = 'drizzle.example.com'`)
      .get() as { redirect_status: number };
    expect(row.redirect_status).toBe(307);
  });

  it('308 на строке без редиректа переписан — он был мусором старого умолчания', () => {
    const { sqlite, servingId } = setup();
    expect(statusOf(sqlite, servingId)).toBe(307);
  });

  it('308, выбранный владельцем для работающего редиректа, остаётся 308', () => {
    const { sqlite, permanentId } = setup();
    expect(statusOf(sqlite, permanentId)).toBe(308);
  });

  it('прочие явные коды не трогаются', () => {
    const { sqlite, temporaryId } = setup();
    expect(statusOf(sqlite, temporaryId)).toBe(302);
  });

  it('таблица пересобрана без потерь: строки, уникальность домена и каскад на месте', () => {
    const { sqlite, projectId, servingId } = setup();

    const rows = sqlite.prepare(`SELECT * FROM domains WHERE project_id = ?`).all(projectId);
    expect(rows).toHaveLength(3);

    const primary = sqlite.prepare(`SELECT * FROM domains WHERE id = ?`).get(servingId) as {
      domain: string;
      is_primary: number;
      ssl_status: string;
    };
    expect(primary.domain).toBe('example.com');
    expect(primary.is_primary).toBe(1);
    expect(primary.ssl_status).toBe('pending');

    expect(() =>
      sqlite
        .prepare(`INSERT INTO domains (id, project_id, domain) VALUES (?, ?, 'example.com')`)
        .run(randomHex(8), projectId),
    ).toThrow();

    sqlite.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
    expect(
      sqlite.prepare(`SELECT * FROM domains WHERE project_id = ?`).all(projectId),
    ).toHaveLength(0);
  });
});
