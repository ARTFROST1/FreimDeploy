import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { auditLog, servers, projects, users } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createProjectsRouter } from '../projects.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

type Env = { Variables: { db: DbClient } };

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient) {
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function seedProject(db: DbClient, autoDeploy = false) {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  // Без строки users запись аудита молча теряется на FK (recordAudit не бросает),
  // и тест проверял бы фикстуру, а не роут.
  db.insert(users)
    .values({ id: 'test-user-id', username: 'owner', passwordHash: 'x', role: 'owner' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
      autoDeploy,
    })
    .run();
}

function put(db: DbClient, body: Record<string, unknown>) {
  return makeApp(db).request('/api/projects/p1', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Инцидент 03.09.2026 упёрся не только в отсутствие логов, но и в отсутствие
 * следа: по журналу нельзя было ответить на простейший вопрос «а вчера, когда
 * пуш не доехал, тумблер вообще был включён?». `auto_deploy` — это дверь того
 * же веса, что `webhook_secret.issued`: включённый автодеплой даёт ПУШУ право
 * провести код на клиентский сервер без единого входа в панель. Выдача секрета
 * в журнал попадает (`docs/map/security.md`), а включение автодеплоя — нет,
 * хотя открывает ту же дверь.
 */
describe('PUT /api/projects/:id — журнал смены автодеплоя', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('включение пишет auto_deploy.enabled с проектом и веткой', async () => {
    seedProject(db, false);

    const res = await put(db, { autoDeploy: true });
    expect(res.status).toBe(200);

    const rows = db.select().from(auditLog).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event).toBe('auto_deploy.enabled');
    expect(rows[0]!.username).toBe('owner');
    const details = JSON.parse(rows[0]!.details!) as Record<string, unknown>;
    expect(details.projectId).toBe('p1');
    expect(details.project).toBe('shop');
    expect(details.branch).toBe('main');
  });

  it('выключение пишет auto_deploy.disabled', async () => {
    seedProject(db, true);

    const res = await put(db, { autoDeploy: false });
    expect(res.status).toBe(200);

    const rows = db.select().from(auditLog).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event).toBe('auto_deploy.disabled');
  });

  it('смена только ветки автодеплоя — тоже событие: она меняет, ЧЕЙ пуш деплоит', async () => {
    seedProject(db, true);

    const res = await put(db, { autoDeployBranch: 'release' });
    expect(res.status).toBe(200);

    const rows = db.select().from(auditLog).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.event).toBe('auto_deploy.enabled');
    const details = JSON.parse(rows[0]!.details!) as Record<string, unknown>;
    expect(details.branch).toBe('release');
  });

  it('правка, не трогающая автодеплой, не пишет ничего — лента не про переименования', async () => {
    seedProject(db, true);

    const res = await put(db, { name: 'shop-2' });
    expect(res.status).toBe(200);

    expect(db.select().from(auditLog).all()).toHaveLength(0);
  });

  it('повторное сохранение того же значения не пишет ничего', async () => {
    seedProject(db, true);

    const res = await put(db, { autoDeploy: true });
    expect(res.status).toBe(200);

    expect(db.select().from(auditLog).all()).toHaveLength(0);
  });
});
