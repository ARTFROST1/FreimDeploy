import { describe, it, expect } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createDb, runMigrations } from '../client.js';
import * as schema from '../schema.js';

const MIGRATIONS = resolve(import.meta.dirname, '../migrations');

describe('runMigrations', () => {
  it('brings a fresh DB to the current schema (idempotent)', () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'fd-portal-')), 'portal.db');
    const { db, sqlite } = createDb(dbPath);
    runMigrations(db);
    runMigrations(db); // повторный вызов — no-op
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(tables).toContain('portal_clients');
    expect(tables).toContain('portal_sessions');
    expect(tables).toContain('portal_login_attempts');
    sqlite.close();
  });

  /**
   * The hardening migration (0001) runs against a LIVE database with real
   * clients in it. It only ever adds tables and adds columns WITH defaults, and
   * this test is what holds that line: it stops at 0000, puts a client and a
   * draft in, and only then applies the rest — so a future migration that
   * rewrites or drops existing data fails here rather than on the production
   * host.
   */
  it('applies cleanly on top of a POPULATED 0000 database, preserving every row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fd-portal-populated-'));
    const dbPath = join(dir, 'portal.db');

    // ── Stage 1: a database at migration 0000 only ──────────────────────────
    // A trimmed copy of the migrations folder (journal truncated to idx 0) is
    // how the migrator is persuaded to stop there.
    const stage1 = join(dir, 'migrations-0000');
    mkdirSync(join(stage1, 'meta'), { recursive: true });
    cpSync(
      join(MIGRATIONS, '0000_harsh_skullbuster.sql'),
      join(stage1, '0000_harsh_skullbuster.sql'),
    );
    cpSync(join(MIGRATIONS, 'meta/0000_snapshot.json'), join(stage1, 'meta/0000_snapshot.json'));
    const journal = JSON.parse(readFileSync(join(MIGRATIONS, 'meta/_journal.json'), 'utf8')) as {
      entries: unknown[];
    };
    expect(journal.entries.length).toBeGreaterThan(1); // there IS something to apply in stage 2
    writeFileSync(
      join(stage1, 'meta/_journal.json'),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) }),
    );

    const { db, sqlite } = createDb(dbPath);
    // Not `runMigrations` — that one is hardwired to the real folder.
    migrate(db, { migrationsFolder: stage1 });

    // A pre-existing client, written by the OLD schema (no new columns yet).
    sqlite
      .prepare(
        `INSERT INTO portal_clients
           (id, email, password_hash, frostdeploy_base_url, frostdeploy_project_id,
            frostdeploy_api_key_encrypted, github_pat_encrypted, repo_owner, repo_name,
            branch, site_url)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        'legacy-client',
        'legacy@example.com',
        'legacy-hash',
        'https://panel.example.com',
        'proj1',
        'cipher-a',
        'cipher-b',
        'acme',
        'demo',
        'main',
        'https://legacy.example.com',
      );
    sqlite
      .prepare('INSERT INTO portal_drafts (client_id, collection, value_json) VALUES (?,?,?)')
      .run('legacy-client', 'faq', '[]');

    // ── Stage 2: the real migration set ─────────────────────────────────────
    runMigrations(db);

    const client = db.select().from(schema.portalClients).all()[0]!;
    // Nothing was rewritten…
    expect(client.id).toBe('legacy-client');
    expect(client.email).toBe('legacy@example.com');
    expect(client.passwordHash).toBe('legacy-hash');
    expect(client.githubPatEncrypted).toBe('cipher-b');
    // …and the new columns got safe, backwards-compatible defaults. In
    // particular `mustChangePassword` is FALSE for an existing client: raising it
    // would have locked every live client out of their own editor on deploy.
    expect(client.mustChangePassword).toBe(false);
    expect(client.totpEnabled).toBe(false);
    expect(client.totpSecret).toBeNull();

    // Drafts untouched, and the new tables are there and empty.
    expect(db.select().from(schema.portalDrafts).all()).toHaveLength(1);
    expect(db.select().from(schema.portalSessions).all()).toHaveLength(0);
    expect(db.select().from(schema.portalLoginAttempts).all()).toHaveLength(0);

    // Idempotent on a populated DB too.
    runMigrations(db);
    expect(db.select().from(schema.portalClients).all()).toHaveLength(1);

    sqlite.close();
  });
});
