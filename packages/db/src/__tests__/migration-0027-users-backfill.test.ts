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
 * Migration 0027 (v2-users, task П4) turns the panel's single implicit account
 * into a row. The dangerous part is not the two new tables — it is the backfill,
 * which runs on BOOT against a live installation that is currently logged in.
 *
 * Three properties are load-bearing and each has a case here:
 *  1. The owner row is built from `settings.admin_password_hash` and the
 *     existing TOTP material, so the operator's CURRENT credentials keep
 *     working — including a second factor that is already enrolled.
 *  2. Every existing session is re-pointed at that owner row, so a panel update
 *     does not log every device out.
 *  3. A fresh install (settings empty, migrations run before the setup wizard)
 *     creates NO user at all — the wizard does that. Fabricating an account with
 *     a NULL password hash would be a table with an unauthenticatable owner in
 *     it, which is worse than none.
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

interface UserRow {
  id: string;
  username: string;
  display_name: string | null;
  password_hash: string;
  role: string;
  totp_secret_enc: string | null;
  totp_enabled: number;
  totp_recovery_codes: string | null;
  totp_failed_count: number;
  totp_locked_until: string | null;
  disabled: number;
  last_login_at: string | null;
}

describe('migration 0027: users + audit_log + sessions.user_id backfill', () => {
  let tmpDir: string | null = null;
  let sqlite: Database.Database | null = null;

  afterEach(() => {
    if (sqlite) sqlite.close();
    sqlite = null;
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = null;
  });

  /** A live installation as it looks before 0027: settings + an open session. */
  function setupConfigured(opts: { totp?: boolean } = {}) {
    tmpDir = prunedMigrationsFolder('0027_v2-users');
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });

    migrate(db, { migrationsFolder: tmpDir });

    const put = (key: string, value: string, enc = 0) =>
      sqlite!
        .prepare(`INSERT INTO settings (key, value, is_encrypted) VALUES (?, ?, ?)`)
        .run(key, value, enc);

    put('admin_password_hash', 'scrypt$fake$hash$for$the$owner');
    put('session_secret', 'marker');
    if (opts.totp) {
      put('totp_secret', 'v1.deadbeef.iv.ct.tag', 1);
      put('totp_enabled', 'true');
      put('totp_recovery_codes', 'hash1\nhash2\nhash3');
    }

    const sessionId = randomHex(8);
    // `role` is written here on purpose: this is a PRE-0027 row, and the column
    // was still being filled back then (review M3 stopped new writes; the
    // column itself stays, migration 0011 shipped it everywhere).
    sqlite
      .prepare(`INSERT INTO sessions (id, token_hash, role, expires_at) VALUES (?, ?, 'admin', ?)`)
      .run(sessionId, randomHex(32), new Date(Date.now() + 3_600_000).toISOString());

    migrate(db, { migrationsFolder: REAL_MIGRATIONS });
    return { sqlite: sqlite!, db, sessionId };
  }

  /** A brand-new install: migrations run on boot before the wizard writes anything. */
  function setupFresh() {
    tmpDir = prunedMigrationsFolder('0027_v2-users');
    sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite, { schema });
    migrate(db, { migrationsFolder: tmpDir });
    migrate(db, { migrationsFolder: REAL_MIGRATIONS });
    return { sqlite: sqlite!, db };
  }

  it('applies cleanly and is idempotent', () => {
    const { db } = setupConfigured();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('creates exactly one owner carrying the existing password hash', () => {
    const { sqlite } = setupConfigured();
    const rows = sqlite.prepare(`SELECT * FROM users`).all() as UserRow[];
    expect(rows).toHaveLength(1);
    const owner = rows[0]!;
    expect(owner.username).toBe('owner');
    expect(owner.role).toBe('owner');
    expect(owner.password_hash).toBe('scrypt$fake$hash$for$the$owner');
    expect(owner.disabled).toBe(0);
    expect(owner.totp_failed_count).toBe(0);
    expect(owner.totp_locked_until).toBeNull();
    expect(owner.last_login_at).toBeNull();
  });

  it('carries an already-enrolled second factor across, still enabled', () => {
    const { sqlite } = setupConfigured({ totp: true });
    const owner = sqlite.prepare(`SELECT * FROM users`).get() as UserRow;
    expect(owner.totp_secret_enc).toBe('v1.deadbeef.iv.ct.tag');
    expect(owner.totp_enabled).toBe(1);
    expect(owner.totp_recovery_codes).toBe('hash1\nhash2\nhash3');
  });

  it('leaves an unenrolled panel with the factor OFF and no secret', () => {
    const { sqlite } = setupConfigured();
    const owner = sqlite.prepare(`SELECT * FROM users`).get() as UserRow;
    expect(owner.totp_secret_enc).toBeNull();
    expect(owner.totp_enabled).toBe(0);
    expect(owner.totp_recovery_codes).toBeNull();
  });

  it('keeps the old settings keys in place as rollback insurance', () => {
    const { sqlite } = setupConfigured({ totp: true });
    const keys = (sqlite.prepare(`SELECT key FROM settings`).all() as Array<{ key: string }>).map(
      (r) => r.key,
    );
    expect(keys).toContain('admin_password_hash');
    expect(keys).toContain('totp_secret');
    expect(keys).toContain('totp_enabled');
  });

  it('re-points every live session at the owner (no forced logout on update)', () => {
    const { sqlite, sessionId } = setupConfigured();
    const owner = sqlite.prepare(`SELECT id FROM users`).get() as { id: string };
    const session = sqlite.prepare(`SELECT user_id FROM sessions WHERE id = ?`).get(sessionId) as {
      user_id: string | null;
    };
    expect(session.user_id).toBe(owner.id);
  });

  it('creates NO user on a fresh install — the setup wizard does that', () => {
    const { sqlite } = setupFresh();
    expect(sqlite.prepare(`SELECT COUNT(*) AS n FROM users`).get()).toEqual({ n: 0 });
  });

  it('deleting a user cascades their sessions but only nulls the audit trail', () => {
    const { sqlite, sessionId } = setupConfigured();
    const owner = sqlite.prepare(`SELECT id FROM users`).get() as { id: string };
    sqlite
      .prepare(`INSERT INTO audit_log (id, user_id, username, event) VALUES (?, ?, 'owner', ?)`)
      .run(randomHex(8), owner.id, 'auth.login');

    sqlite.prepare(`DELETE FROM users WHERE id = ?`).run(owner.id);

    expect(
      sqlite.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE id = ?`).get(sessionId),
    ).toEqual({ n: 0 });
    const entry = sqlite.prepare(`SELECT user_id, username, event FROM audit_log`).get() as {
      user_id: string | null;
      username: string;
      event: string;
    };
    // The trail must survive the account it accuses — that is why `username` is
    // denormalised next to the FK.
    expect(entry.user_id).toBeNull();
    expect(entry.username).toBe('owner');
    expect(entry.event).toBe('auth.login');
  });

  it('indexes `username` exactly once — the unique constraint IS the index', () => {
    // Review M8: 0027 originally created `idx_users_username` beside the unique
    // index on the same single column. SQLite would never choose the second one
    // over the unique one, so it was pure write cost on every account change.
    const { sqlite } = setupFresh();
    const indexes = (
      sqlite.prepare(`PRAGMA index_list('users')`).all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes.filter((n) => !n.startsWith('sqlite_autoindex'))).toEqual([
      'users_username_unique',
    ]);
  });

  it('exposes both tables through the drizzle schema', () => {
    const { db } = setupFresh();
    db.insert(schema.users)
      .values({ username: 'ivan', passwordHash: 'h', role: 'operator', displayName: 'Иван' })
      .run();
    const created = db.select().from(schema.users).all()[0]!;
    expect(created.role).toBe('operator');
    expect(created.disabled).toBe(false);
    expect(created.totpEnabled).toBe(false);
    expect(created.totpFailedCount).toBe(0);

    db.insert(schema.auditLog)
      .values({ userId: created.id, username: 'ivan', event: 'user.created' })
      .run();
    const entry = db.select().from(schema.auditLog).all()[0]!;
    expect(entry.event).toBe('user.created');
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2} /);
  });
});
