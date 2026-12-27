import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { projects, deployments, servers, jobs, deploymentLogs } from '../schema';
import * as schema from '../schema';
import { randomHex } from '../utils';

function createTestDb() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder: resolve(import.meta.dirname, '..', 'migrations') });
  return { db, sqlite };
}

function insertServer(db: ReturnType<typeof createTestDb>['db'], id: string) {
  db.insert(servers)
    .values({
      id,
      name: `srv-${id}`,
      host: '127.0.0.1',
      isLocal: true,
      status: 'online',
    })
    .run();
}

describe('Database Schema', () => {
  let db: ReturnType<typeof createTestDb>['db'];
  let sqlite: ReturnType<typeof createTestDb>['sqlite'];

  beforeEach(() => {
    const ctx = createTestDb();
    db = ctx.db;
    sqlite = ctx.sqlite;
  });

  it('should create all 23 tables', () => {
    const tables = sqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'",
      )
      .all() as { name: string }[];
    const tableNames = tables.map((t) => t.name).sort();
    expect(tableNames).toEqual([
      // Panel accounts audit trail (migration 0027, task П4).
      'audit_log',
      // Stage 4 backups orchestration (migration 0022), spec §12.1.
      'backup_runs',
      'clients',
      // One managed PostgreSQL per project (migration 0029, task П6).
      'databases',
      'deployment_logs',
      'deployments',
      'domains',
      'env_variables',
      // GitHub App config, single row (migration 0026, task П3).
      'github_apps',
      'jobs',
      // Persistent brute-force lockout + login audit trail (AUDIT Zone A).
      'login_attempts',
      // Скачанная иконка сайта, BLOB на проект (миграция 0030) — каскадом
      // уходит вместе с проектом.
      'project_favicons',
      // Превью главной страницы проекта (миграция 0035, §3.12). Форма
      // повторяет `project_favicons`: тот же вид ассета, те же причины
      // держать байты в БД.
      'project_screenshots',
      'projects',
      // Stage 4 backups orchestration (migration 0022), spec §12.2.
      'restore_drills',
      // Stage 7b granular restore history (migration 0024).
      'restore_runs',
      'servers',
      'services',
      'sessions',
      'settings',
      'ssh_keys',
      // Daily Caddy access-log aggregate, one row per (day, project) —
      // migration 0028, task П5.
      'traffic_stats',
      // Panel accounts (migration 0027, task П4) — the single implicit admin
      // in `settings` became a row with a role.
      'users',
    ]);
  });

  it('should insert and read a project', () => {
    const serverId = randomHex(8);
    insertServer(db, serverId);

    const id = randomHex(8);
    db.insert(projects)
      .values({
        id,
        name: 'test-project',
        serverId,
        repoUrl: 'https://github.com/test/repo',
        kind: 'node',
        port: 4321,
        baseDir: '/srv/frostdeploy/test-project',
        serviceName: 'frostdeploy-test',
      })
      .run();

    const result = db.select().from(projects).all();
    expect(result).toHaveLength(1);
    expect(result[0]!.name).toBe('test-project');
    expect(result[0]!.status).toBe('created');
    expect(result[0]!.branch).toBe('main');
    expect(result[0]!.runtime).toBe('systemd');
    // app_runtime (static|node|python) is a separate column from runtime
    // (systemd|docker) above — nullable until a caller sets it (project-service
    // does, on every create).
    expect(result[0]!.appRuntime).toBeNull();
    expect(result[0]!.role).toBe('web');
  });

  it('should allow static projects without a port', () => {
    const serverId = randomHex(8);
    insertServer(db, serverId);

    db.insert(projects)
      .values({
        id: randomHex(8),
        name: 'static-site',
        serverId,
        repoUrl: 'https://github.com/test/static',
        kind: 'static',
        baseDir: '/srv/frostdeploy/static-site',
        serviceName: 'frostdeploy-static-site',
      })
      .run();

    const result = db.select().from(projects).all();
    expect(result[0]!.port).toBeNull();
    expect(result[0]!.kind).toBe('static');
  });

  it('should allow the same port on different servers but not on one', () => {
    const serverA = randomHex(8);
    const serverB = randomHex(8);
    insertServer(db, serverA);
    insertServer(db, serverB);

    const base = {
      repoUrl: 'https://github.com/test/repo',
      kind: 'node' as const,
      port: 4321,
    };
    db.insert(projects)
      .values({
        id: randomHex(8),
        name: 'site-a',
        serverId: serverA,
        baseDir: '/srv/frostdeploy/site-a',
        serviceName: 'fd-site-a',
        ...base,
      })
      .run();

    // Same port, different server — OK
    db.insert(projects)
      .values({
        id: randomHex(8),
        name: 'site-b',
        serverId: serverB,
        baseDir: '/srv/frostdeploy/site-b',
        serviceName: 'fd-site-b',
        ...base,
      })
      .run();

    // Same port, same server — must fail
    expect(() =>
      db
        .insert(projects)
        .values({
          id: randomHex(8),
          name: 'site-c',
          serverId: serverA,
          baseDir: '/srv/frostdeploy/site-c',
          serviceName: 'fd-site-c',
          ...base,
        })
        .run(),
    ).toThrow();
  });

  it('should cascade delete deployments and logs when project is deleted', () => {
    const serverId = randomHex(8);
    insertServer(db, serverId);

    const projectId = randomHex(8);
    db.insert(projects)
      .values({
        id: projectId,
        name: 'cascade-test',
        serverId,
        repoUrl: 'https://github.com/test/cascade',
        kind: 'node',
        port: 4322,
        baseDir: '/srv/frostdeploy/cascade-test',
        serviceName: 'frostdeploy-cascade',
      })
      .run();

    const deploymentId = randomHex(8);
    db.insert(deployments)
      .values({
        id: deploymentId,
        projectId,
        commitSha: 'a'.repeat(40),
        status: 'success',
        triggeredBy: 'manual',
      })
      .run();

    db.insert(deploymentLogs)
      .values([
        { deploymentId, seq: 1, chunk: 'cloning...' },
        { deploymentId, seq: 2, chunk: 'building...' },
      ])
      .run();

    expect(db.select().from(deployments).all()).toHaveLength(1);
    expect(db.select().from(deploymentLogs).all()).toHaveLength(2);

    db.delete(projects)
      .where(sql`${projects.id} = ${projectId}`)
      .run();

    expect(db.select().from(deployments).all()).toHaveLength(0);
    expect(db.select().from(deploymentLogs).all()).toHaveLength(0);
  });

  it('should store and claim jobs', () => {
    const serverId = randomHex(8);
    insertServer(db, serverId);

    db.insert(jobs)
      .values({
        id: randomHex(8),
        type: 'deploy',
        serverId,
        payload: JSON.stringify({ sha: 'a'.repeat(40) }),
      })
      .run();

    const queued = db
      .select()
      .from(jobs)
      .where(sql`${jobs.status} = 'queued'`)
      .all();
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0]!.payload).sha).toBe('a'.repeat(40));
  });
});
