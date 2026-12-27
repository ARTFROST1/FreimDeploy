import { describe, it, expect, afterEach } from 'vitest';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0029 (v2-databases) — task П6, «БД как сервис». One managed
 * PostgreSQL per project: the row the panel keeps about a database that lives
 * on a client host and that nothing else in this system can see.
 *
 * The two constraints worth a regression are the ones that are cheap now and
 * impossible later: `project_id` UNIQUE (one per project is a schema fact, so
 * a second POST is a 409 in the database rather than a race the route has to
 * win) and the FK cascade from `projects` (a deleted project must not leave a
 * row pointing at a database nobody can reach through the UI any more).
 */
const REAL_MIGRATIONS = resolve(import.meta.dirname, '..', 'migrations');

describe('migration 0029: databases', () => {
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
         VALUES (?, 'shop', ?, 'https://github.com/x/y', 'node', '/srv/fd/shop', 'fd-shop')`,
      )
      .run(projectId, serverId);

    return { sqlite: sqlite!, db, serverId, projectId };
  }

  const insert = (db: ReturnType<typeof drizzle>, projectId: string, serverId: string, over = {}) =>
    db
      .insert(schema.databases)
      .values({
        projectId,
        serverId,
        slug: 'shop',
        dbName: 'fdb_shop',
        dbUser: 'fdb_shop',
        passwordEnc: 'v1.kid.ciphertext',
        ...over,
      })
      .run();

  it('applies cleanly on an empty database', () => {
    expect(() => setup()).not.toThrow();
  });

  it('is idempotent: re-running the full migration history is a no-op', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('inserts through the drizzle schema with the documented defaults', () => {
    const { db, projectId, serverId } = setup();
    insert(db, projectId, serverId);

    const row = db.select().from(schema.databases).all()[0]!;
    expect(row.engine).toBe('postgres');
    // A fresh row is `creating`, never `ready`: the row is written BEFORE the
    // helper runs, so that a crash mid-provisioning leaves something the panel
    // can show and the owner can delete, rather than an invisible database.
    expect(row.status).toBe('creating');
    expect(row.slug).toBe('shop');
    expect(row.id).toBeTruthy();
    expect(row.createdAt).toBeTruthy();
  });

  it('enforces ONE database per project', () => {
    const { db, projectId, serverId } = setup();
    insert(db, projectId, serverId);
    // The MVP answer to "give my site a Postgres" is one database. Making that
    // a unique index rather than a check in the service means the second
    // concurrent POST loses in the database, not in a race.
    expect(() => insert(db, projectId, serverId, { dbName: 'fdb_shop2' })).toThrow(/UNIQUE/);
  });

  it('cascades delete from projects', () => {
    const { sqlite, db, projectId, serverId } = setup();
    insert(db, projectId, serverId);

    sqlite.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);

    expect(db.select().from(schema.databases).all()).toEqual([]);
  });

  /**
   * NOT a cascade, deliberately: deleting a server row must not silently erase
   * the record of databases that are still on that host. The FK refuses
   * instead, which is a question for the operator rather than a quiet loss.
   */
  it('refuses to delete a server that still has a managed database', () => {
    const { sqlite, db, projectId, serverId } = setup();
    insert(db, projectId, serverId);

    expect(() => sqlite.prepare(`DELETE FROM servers WHERE id = ?`).run(serverId)).toThrow(
      /FOREIGN KEY/,
    );
  });

  it('keeps the slug it was created with, independent of the project name', () => {
    // Review I6: fd-db derives fdb_<slug> from the slug it is given, so a
    // renamed project must not move the target of a later --drop.
    const { sqlite, db, projectId, serverId } = setup();
    insert(db, projectId, serverId);

    sqlite.prepare(`UPDATE projects SET name = 'shop-v2' WHERE id = ?`).run(projectId);

    expect(db.select().from(schema.databases).all()[0]!.slug).toBe('shop');
  });
});
