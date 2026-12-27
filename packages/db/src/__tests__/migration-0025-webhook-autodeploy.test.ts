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
 * Migration 0025 (v2-webhook-autodeploy, task П1) adds three nullable/
 * defaulted columns to `projects`: `webhook_secret` (ciphertext, null until a
 * secret is issued), `auto_deploy` (bool, default false — a project must opt
 * in before a webhook POST can trigger anything), `auto_deploy_branch`
 * (null = fall back to the project's own `branch`). All three are additive
 * with safe defaults, so every pre-existing project row must survive the
 * migration with auto-deploy OFF and no secret — never NULL where a NOT NULL
 * default applies, never an accidentally-enabled webhook.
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

describe('migration 0025: projects.webhook_secret / auto_deploy / auto_deploy_branch', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  function setup() {
    tmpDir = prunedMigrationsFolder('0025_v2-webhook-autodeploy');

    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    // State before 0025: projects exists, none of the three new columns do.
    migrate(db, { migrationsFolder: tmpDir });

    const serverId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO servers (id, name, host, is_local, status) VALUES (?, 'srv', '127.0.0.1', 1, 'online')`,
      )
      .run(serverId);

    // A project row created BEFORE this migration ever ran — no webhook
    // columns exist yet to set.
    const projectId = randomHex(8);
    sqlite
      .prepare(
        `INSERT INTO projects (id, name, server_id, repo_url, branch, kind, base_dir, service_name)
         VALUES (?, 'legacy', ?, 'https://github.com/x/y', 'main', 'static', '/srv/fd/legacy', 'fd-legacy')`,
      )
      .run(projectId, serverId);

    // Now apply the full history, including 0025.
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });

    return { sqlite: sqlite!, db, serverId, projectId };
  }

  it('applies cleanly and is idempotent', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('a pre-existing project row survives with auto-deploy OFF and no secret', () => {
    const { sqlite, projectId } = setup();
    const row = sqlite
      .prepare(`SELECT webhook_secret, auto_deploy, auto_deploy_branch FROM projects WHERE id = ?`)
      .get(projectId) as {
      webhook_secret: string | null;
      auto_deploy: number;
      auto_deploy_branch: string | null;
    };
    expect(row.webhook_secret).toBeNull();
    expect(row.auto_deploy).toBe(0);
    expect(row.auto_deploy_branch).toBeNull();
  });

  it('a new row inserted via drizzle defaults auto_deploy to false with no secret/branch', () => {
    const { db, serverId } = setup();
    db.insert(schema.projects)
      .values({
        name: 'fresh',
        serverId,
        repoUrl: 'https://github.com/x/z',
        kind: 'static',
        baseDir: '/srv/fd/fresh',
        serviceName: 'fd-fresh',
      })
      .run();

    const rows = db.select().from(schema.projects).all();
    const created = rows.find((r) => r.name === 'fresh');
    expect(created?.autoDeploy).toBe(false);
    expect(created?.webhookSecret).toBeNull();
    expect(created?.autoDeployBranch).toBeNull();
  });

  it('exposed via the drizzle schema with autoDeploy=true and a secret set explicitly', () => {
    const { db, serverId } = setup();
    db.insert(schema.projects)
      .values({
        name: 'hooked',
        serverId,
        repoUrl: 'https://github.com/x/w',
        kind: 'static',
        baseDir: '/srv/fd/hooked',
        serviceName: 'fd-hooked',
        autoDeploy: true,
        autoDeployBranch: 'release',
        webhookSecret: 'v1.deadbeef.iv.ct.tag',
      })
      .run();

    const rows = db.select().from(schema.projects).all();
    const created = rows.find((r) => r.name === 'hooked');
    expect(created?.autoDeploy).toBe(true);
    expect(created?.autoDeployBranch).toBe('release');
    expect(created?.webhookSecret).toBe('v1.deadbeef.iv.ct.tag');
  });
});
