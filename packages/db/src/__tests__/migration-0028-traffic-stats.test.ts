import { describe, it, expect, afterEach } from 'vitest';
import { resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '../schema';
import { randomHex } from '../utils';

/**
 * Migration 0028 (v2-traffic-stats) — task П5 (ROADMAP §3.5). Adds
 * `traffic_stats`, one row per (day, project): the daily aggregate the
 * traffic scheduler (server/src/services/traffic-scheduler.ts) upserts from
 * parsed Caddy access-log lines.
 */
const REAL_MIGRATIONS = resolve(import.meta.dirname, '..', 'migrations');

describe('migration 0028: traffic_stats', () => {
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

  it('applies cleanly on an empty database', () => {
    expect(() => setup()).not.toThrow();
  });

  it('is idempotent: re-running the full migration history is a no-op', () => {
    const { db } = setup();
    expect(() => migrate(db, { migrationsFolder: REAL_MIGRATIONS })).not.toThrow();
  });

  it('inserts a row via the drizzle schema with defaults applied', () => {
    const { db, projectId } = setup();
    db.insert(schema.trafficStats).values({ projectId, day: '2026-08-24' }).run();

    const rows = db.select().from(schema.trafficStats).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.requests).toBe(0);
    expect(rows[0]!.bytesOut).toBe(0);
    expect(rows[0]!.topPathsJson).toBe('[]');
    expect(rows[0]!.serviceId).toBeNull();
  });

  it('enforces one row per (day, project) — idempotent upsert relies on this', () => {
    const { sqlite, projectId } = setup();
    sqlite
      .prepare(`INSERT INTO traffic_stats (id, project_id, day) VALUES (?, ?, '2026-08-24')`)
      .run(randomHex(8), projectId);

    expect(() =>
      sqlite!
        .prepare(`INSERT INTO traffic_stats (id, project_id, day) VALUES (?, ?, '2026-08-24')`)
        .run(randomHex(8), projectId),
    ).toThrow(/UNIQUE/);
  });

  it('cascades delete from projects to traffic_stats', () => {
    const { sqlite, projectId } = setup();
    const id = randomHex(8);
    sqlite
      .prepare(`INSERT INTO traffic_stats (id, project_id, day) VALUES (?, ?, '2026-08-24')`)
      .run(id, projectId);

    sqlite.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);

    expect(sqlite.prepare(`SELECT * FROM traffic_stats WHERE id = ?`).get(id)).toBeUndefined();
  });

  it('stores the full set of aggregated columns', () => {
    const { db, projectId } = setup();
    db.insert(schema.trafficStats)
      .values({
        projectId,
        day: '2026-08-24',
        requests: 120,
        bytesOut: 4096,
        status2xx: 100,
        status3xx: 10,
        status4xx: 8,
        status5xx: 2,
        topPathsJson: JSON.stringify([{ path: '/', count: 50 }]),
      })
      .run();

    const row = db.select().from(schema.trafficStats).all()[0]!;
    expect(row.requests).toBe(120);
    expect(row.status4xx).toBe(8);
    expect(JSON.parse(row.topPathsJson)).toEqual([{ path: '/', count: 50 }]);
  });
});
