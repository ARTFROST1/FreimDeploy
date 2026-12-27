import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import * as githubAppService from '../../services/github-app-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const { createProjectsRouter } = await import('../projects.js');

function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'demo',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/demo',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy',
      serviceName: 'fd-demo',
      unixUser: 'fd-demo',
    })
    .run();
  return db;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

/**
 * `GET /:id/github-app-coverage` — отдельный ленивый маршрут вместо поля в
 * детали проекта: деталь синхронна и открывается постоянно, а этот ответ
 * требует похода в GitHub. Ключевое требование — МЯГКИЕ отказы: карточка
 * автодеплоя обязана различать «точно не покрывает» и «выяснить не удалось»,
 * иначе она соврёт владельцу (тот же класс ловушки, что QA F-1).
 */
describe('GET /api/projects/:id/github-app-coverage', () => {
  let db: DbClient;
  beforeEach(() => {
    vi.restoreAllMocks();
    db = makeDb();
  });

  const get = (id = 'p1') => makeApp(db).request(`/api/projects/${id}/github-app-coverage`);

  it('App не настроен → covers:false, reason:no-app, в GitHub не ходим', async () => {
    vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue(undefined as never);
    const spy = vi.spyOn(githubAppService, 'repoAccessibleToInstallation');
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ covers: false, reason: 'no-app' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('репозиторий покрыт → covers:true', async () => {
    vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue({ installationId: 7 } as never);
    vi.spyOn(githubAppService, 'repoAccessibleToInstallation').mockResolvedValue(true);
    expect((await (await get()).json()).data).toEqual({ covers: true, reason: null });
  });

  it('репозиторий вне установки → covers:false', async () => {
    vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue({ installationId: 7 } as never);
    vi.spyOn(githubAppService, 'repoAccessibleToInstallation').mockResolvedValue(false);
    expect((await (await get()).json()).data).toEqual({ covers: false, reason: null });
  });

  it('GitHub недоступен → covers:null («не знаем»), а не false и не 500', async () => {
    vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue({ installationId: 7 } as never);
    vi.spyOn(githubAppService, 'repoAccessibleToInstallation').mockRejectedValue(
      new Error('GitHub App: failed to list installation repos (503)'),
    );
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ covers: null, reason: 'unavailable' });
  });

  it('чужой id → 404', async () => {
    expect((await get('nope')).status).toBe(404);
  });
});
