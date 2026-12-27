import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, jobs, envVariables } from '@fd/db';
import { eq } from 'drizzle-orm';
import type { DbClient } from '@fd/db';
import * as gitService from '../../services/git-service.js';
import * as settingsService from '../../services/settings-service.js';
import * as githubAppService from '../../services/github-app-service.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const { createProjectsRouter } = await import('../projects.js');

/** Enough of WorkerRuntime for this route: `wake()` is a no-op observer. */
function fakeRuntime() {
  return {
    bus: { subscribe: () => () => {}, emit: () => {} },
    controller: { wake: () => {} },
  } as never;
}

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // Task П4: these mount a single router without the real middleware stack, so
  // nothing would put a caller on the context and every `requirePermission`
  // gate would answer 403 — correct fail-closed behaviour, hence the explicit
  // owner here. Role-specific refusals are covered by permissions.test.ts.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/projects', createProjectsRouter(fakeRuntime()));
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedLocalServer(db: DbClient) {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
}

describe('POST /api/projects', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(settingsService, 'getGithubPat').mockReturnValue(undefined);
  });

  // ROADMAP §3.25: автодеплой включается САМ, если репозиторий покрыт
  // установленным GitHub App. Именно записью в БД — вебхук читает только
  // сохранённое значение (урок QA F-1).
  describe('автодеплой по покрытию GitHub App', () => {
    const body = (repoUrl: string) =>
      JSON.stringify({ repoUrl, name: 'demo', branch: 'main', skipInitialDeploy: true });

    function withApp(covers: boolean | Error) {
      vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue({
        installationId: 777,
      } as never);
      vi.spyOn(githubAppService, 'repoAccessibleToInstallation').mockImplementation(async () => {
        if (covers instanceof Error) throw covers;
        return covers;
      });
    }

    it('репозиторий покрыт App → auto_deploy записан включённым', async () => {
      withApp(true);
      const db = makeDb();
      seedLocalServer(db);
      const res = await makeApp(db).request('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body('https://github.com/acme/demo'),
      });
      expect(res.status).toBe(201);
      const row = db.select().from(schema.projects).all()[0]!;
      expect(row.autoDeploy).toBe(true);
    });

    it('репозиторий вне установки → автодеплой выключен', async () => {
      withApp(false);
      const db = makeDb();
      seedLocalServer(db);
      await makeApp(db).request('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body('https://github.com/acme/other'),
      });
      expect(db.select().from(schema.projects).all()[0]!.autoDeploy).toBe(false);
    });

    it('App не настроен → автодеплой выключен, похода в GitHub нет', async () => {
      vi.spyOn(githubAppService, 'getGithubApp').mockReturnValue(undefined as never);
      const spy = vi.spyOn(githubAppService, 'repoAccessibleToInstallation');
      const db = makeDb();
      seedLocalServer(db);
      await makeApp(db).request('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body('https://github.com/acme/demo'),
      });
      expect(db.select().from(schema.projects).all()[0]!.autoDeploy).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    it('GitHub недоступен → автодеплой выключен, создание проекта НЕ падает', async () => {
      // Включённый автодеплой, который молча не сработает, хуже выключенного,
      // который видно. И уж точно нельзя ронять создание проекта из-за GitHub.
      withApp(new Error('GitHub App: failed to list installation repos (503)'));
      const db = makeDb();
      seedLocalServer(db);
      const res = await makeApp(db).request('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body('https://github.com/acme/demo'),
      });
      expect(res.status).toBe(201);
      expect(db.select().from(schema.projects).all()[0]!.autoDeploy).toBe(false);
    });
  });

  it('without skipInitialDeploy: enqueues the first deploy and reports deployQueued: true (unchanged behaviour)', async () => {
    vi.spyOn(gitService, 'getCommits').mockResolvedValue([
      { sha: 'abc123', message: 'Initial commit', author: 'a', date: '2026-07-24' },
    ]);
    const db = makeDb();
    seedLocalServer(db);
    const app = makeApp(db);

    const res = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoUrl: 'https://github.com/acme/demo',
        branch: 'main',
        name: 'demo',
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.deployQueued).toBe(true);

    const rows = db.select().from(jobs).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.projectId).toBe(body.data.id);
  });

  it('with skipInitialDeploy: true — creates the project but enqueues no job, deployQueued: false', async () => {
    const getCommitsSpy = vi.spyOn(gitService, 'getCommits');
    const db = makeDb();
    seedLocalServer(db);
    const app = makeApp(db);

    const res = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoUrl: 'https://github.com/acme/demo',
        branch: 'main',
        name: 'demo',
        skipInitialDeploy: true,
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.deployQueued).toBe(false);
    // The commit resolution/enqueue path must never even run.
    expect(getCommitsSpy).not.toHaveBeenCalled();

    const rows = db.select().from(jobs).all();
    expect(rows).toHaveLength(0);

    // The project (and its backfilled 'app' service) exist regardless.
    const getRes = await app.request(`/api/projects/${body.data.id}`);
    const getBody = await getRes.json();
    expect(getBody.data.services).toHaveLength(1);
    expect(getBody.data.services[0].name).toBe('app');
  });

  it('persists the "include in build" (buildExposed) flag on wizard-created env vars', async () => {
    // Regression for the final-review finding: createProjectSchema used to
    // strip `buildExposed` (zod drops unknown keys by default), and
    // createProject's env insert never read it either, so the new-project
    // wizard's "в сборку" checkbox was a silent no-op — every var landed as
    // buildExposed=false regardless of what the owner ticked.
    const db = makeDb();
    seedLocalServer(db);
    const app = makeApp(db);

    const res = await app.request('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repoUrl: 'https://github.com/acme/demo',
        branch: 'main',
        name: 'demo',
        skipInitialDeploy: true,
        envVars: [
          { key: 'APP_TITLE', value: 'Demo', isSecret: false, buildExposed: true },
          { key: 'DB_PASSWORD', value: 'hunter2', isSecret: true },
        ],
      }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);

    const rows = db
      .select()
      .from(envVariables)
      .where(eq(envVariables.projectId, body.data.id))
      .all();
    const title = rows.find((r) => r.key === 'APP_TITLE');
    const password = rows.find((r) => r.key === 'DB_PASSWORD');
    expect(title?.buildExposed).toBe(true);
    // Absent buildExposed on the create path defaults to false, not undefined/null.
    expect(password?.buildExposed).toBe(false);
  });
});
