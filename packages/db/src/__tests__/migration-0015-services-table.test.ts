import { describe, it, expect, afterEach } from 'vitest';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0015 (v2-services-table) adds the `services` table (multiservice
 * model, spec §4.1): one project can now hold N services (each with its own
 * runtime/port/systemd unit). This test applies the full migration history
 * to a fresh in-memory DB and proves the table's constraints: uniqueness of
 * (project_id, name), (server_id, port), (server_id, service_name), and
 * cascade delete from projects.
 */
const REAL_MIGRATIONS = resolve(import.meta.dirname, '..', 'migrations');

describe('migration 0015: services table', () => {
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
         VALUES (?, 'proj', ?, 'https://github.com/x/y', 'node', '/srv/fd/proj', 'fd-proj')`,
      )
      .run(projectId, serverId);

    return { sqlite: sqlite!, db, serverId, projectId };
  }

  function insertService(
    sqlite: Database.Database,
    opts: { projectId: string; serverId: string; name: string; serviceName: string; port?: number },
  ) {
    sqlite
      .prepare(
        `INSERT INTO services (id, project_id, server_id, name, runtime, service_name, port)
         VALUES (?, ?, ?, ?, 'node', ?, ?)`,
      )
      .run(
        randomHex(8),
        opts.projectId,
        opts.serverId,
        opts.name,
        opts.serviceName,
        opts.port ?? null,
      );
  }

  it('applies cleanly on an empty database', () => {
    expect(() => setup()).not.toThrow();
  });

  it('rejects two services on the same project with the same name', () => {
    const { sqlite, projectId, serverId } = setup();
    insertService(sqlite, { projectId, serverId, name: 'web', serviceName: 'fd-proj-web' });
    expect(() =>
      insertService(sqlite, { projectId, serverId, name: 'web', serviceName: 'fd-proj-web-2' }),
    ).toThrow();
  });

  it('rejects two services on the same server with the same port', () => {
    const { sqlite, projectId, serverId } = setup();
    insertService(sqlite, {
      projectId,
      serverId,
      name: 'web',
      serviceName: 'fd-proj-web',
      port: 4300,
    });
    expect(() =>
      insertService(sqlite, {
        projectId,
        serverId,
        name: 'worker',
        serviceName: 'fd-proj-worker',
        port: 4300,
      }),
    ).toThrow();
  });

  it('rejects two services on the same server with the same service_name', () => {
    const { sqlite, projectId, serverId } = setup();
    insertService(sqlite, { projectId, serverId, name: 'web', serviceName: 'fd-proj-web' });
    expect(() =>
      insertService(sqlite, { projectId, serverId, name: 'worker', serviceName: 'fd-proj-web' }),
    ).toThrow();
  });

  it('cascades delete from projects', () => {
    const { sqlite, projectId, serverId } = setup();
    insertService(sqlite, { projectId, serverId, name: 'web', serviceName: 'fd-proj-web' });

    sqlite.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);

    const rows = sqlite.prepare(`SELECT * FROM services WHERE project_id = ?`).all(projectId);
    expect(rows).toHaveLength(0);
  });

  it('exposes the services table via the drizzle schema', () => {
    const { db, projectId, serverId } = setup();
    db.insert(schema.services)
      .values({
        projectId,
        serverId,
        name: 'web',
        runtime: 'node',
        serviceName: 'fd-proj-web',
      })
      .run();

    const rows = db.select().from(schema.services).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.role).toBe('web');
    expect(rows[0]!.install).toBe('auto');
    expect(rows[0]!.healthcheckPath).toBe('/');
    expect(rows[0]!.status).toBe('created');
  });
});
