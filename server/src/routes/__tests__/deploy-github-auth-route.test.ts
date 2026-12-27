import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import { createDeploysRouter } from '../deploys.js';
import * as deployService from '../../services/deploy-service.js';
import * as gitService from '../../services/git-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { ensureOwnerUser } from '../../services/user-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const LOCAL_SERVER = 'localsrv00000001';
const PROJECT = 'proj-gh-auth';

/**
 * QA И-11. «Задеплоить последний» без явного sha сначала спрашивает у GitHub,
 * какой коммит последний. Когда GitHub отвечает 401, это НЕ «панель сломалась»:
 * связь есть, недействителен токен, и чинится это на странице настроек.
 *
 * Раньше такая ошибка перебрасывалась в глобальный обработчик и приезжала
 * владельцу как 500 «нет связи с сервером» — при том что два соседних роута
 * (`GET /:id/branches`, `/:id/commits`, F-11) и редеплой из портала уже
 * отвечали типизированным 502 `GITHUB_AUTH`. Одна и та же беда имела два
 * разных лица в зависимости от кнопки.
 */
function makeApp(db: DbClient) {
  const runtime = {
    bus: { subscribe: () => () => {}, publish: () => {} },
    notifyDeployOutcome: () => {},
  } as never;
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createDeploysRouter(runtime));
  return app;
}

describe('POST /:id/deploy — отказ GitHub по кредам (И-11)', () => {
  let sqlite: Database.Database;
  let db: DbClient;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    db = drizzle(sqlite, { schema }) as unknown as DbClient;
    migrate(db as never, { migrationsFolder: MIGRATIONS });
    ensureOwnerUser(db, 'owner-hash');
    db.insert(projects)
      .values({
        id: PROJECT,
        name: 'gh-auth',
        serverId: LOCAL_SERVER,
        repoUrl: 'https://github.com/acme/site',
        branch: 'main',
        kind: 'static',
        baseDir: '/srv/frostdeploy/gh-auth',
        serviceName: 'fd-gh-auth',
      })
      .run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sqlite.close();
  });

  it('отвечает 502 GITHUB_AUTH, а не общим 500', async () => {
    vi.spyOn(deployService, 'resolveLatestCommit').mockRejectedValue(
      new gitService.GitHubAuthError(401, 'GitHub API error: 401 Unauthorized'),
    );

    const res = await makeApp(db).request(`/api/projects/${PROJECT}/deploy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error.code).toBe('GITHUB_AUTH');
    // Сырой английский текст от GitHub владельцу не нужен и не показывается.
    expect(body.error.message).not.toContain('401 Unauthorized');
  });

  it('пустой репозиторий по-прежнему 400 — это правда плохой запрос', async () => {
    vi.spyOn(deployService, 'resolveLatestCommit').mockRejectedValue(
      new Error('No commits found in repository'),
    );

    const res = await makeApp(db).request(`/api/projects/${PROJECT}/deploy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('BAD_REQUEST');
  });

  it('прочие отказы (сеть, 5xx) по-прежнему уходят наверх, а не маскируются', async () => {
    // Проверка границы: расширить конверт GITHUB_AUTH на всё подряд значило бы
    // назвать «проблемой с токеном» упавшую сеть и отправить чинить не то.
    vi.spyOn(deployService, 'resolveLatestCommit').mockRejectedValue(
      new Error('getaddrinfo ENOTFOUND api.github.com'),
    );

    const res = await makeApp(db).request(`/api/projects/${PROJECT}/deploy`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).not.toBe(502);
    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});
