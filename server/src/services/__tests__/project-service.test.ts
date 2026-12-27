import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { resolveServices, type FrostdeployConfig } from '@fd/shared';
import type { DbClient } from '@fd/db';
import type { Executor } from '../../lib/executor/index.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// deleteProject's owner-server cleanup goes through getExecutor + removeUnit
// (systemd-unit.ts, which shells out via the executor) — stub the executor so
// tests never actually shell out, while still letting us assert exactly which
// units were torn down. Caddy re-apply after a delete is a real network/SSH
// call in production; stub it too (mirrors cms-service.test.ts's pattern).
const execShellMock = vi.fn<Executor['execShell']>(async () => ({
  stdout: '',
  stderr: '',
  exitCode: 0,
}));
const fakeExecutor: Executor = {
  target: 'fake',
  exec: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
  execShell: execShellMock,
  writeFile: vi.fn(async () => {}),
  readFile: vi.fn(async () => ''),
  fileExists: vi.fn(async () => true),
};
const getExecutorMock = vi.fn(async () => fakeExecutor);

vi.mock('../../lib/executor/index.js', async () => {
  const actual = await vi.importActual<object>('../../lib/executor/index.js');
  return {
    ...actual,
    getExecutor: (...args: unknown[]) => getExecutorMock(...(args as [])),
  };
});

vi.mock('../caddy-service.js', async () => {
  const actual = await vi.importActual<object>('../caddy-service.js');
  return {
    ...actual,
    applyServerCaddyConfig: vi.fn(async () => {}),
  };
});

const resolvePrivateKey = vi.fn(async () => 'fake-key');

import {
  getProject,
  getProjectEnvVars,
  listProjects,
  createProject,
  updateProject,
  deleteProject,
  setProjectEnvVars,
  setPortalApiKey,
  revokePortalApiKey,
  verifyPortalApiKeyForProject,
} from '../project-service.js';

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedProject(db: DbClient): string {
  db.insert(schema.servers)
    .values({ id: 'srv1', name: 'test', host: '127.0.0.1', sshUser: 'deploy', sshPort: 22 })
    .run();
  const project = db
    .insert(schema.projects)
    .values({
      name: 'demo',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/demo',
      kind: 'static',
      baseDir: '/srv/frostdeploy/demo',
      serviceName: 'demo',
    })
    .returning({ id: schema.projects.id })
    .get();
  return project.id;
}

describe('portal API key lifecycle', () => {
  let db: DbClient;
  let projectId: string;

  beforeEach(() => {
    db = createDb();
    projectId = seedProject(db);
  });

  it('setPortalApiKey returns a plaintext key that verifies afterwards', () => {
    const key = setPortalApiKey(db, projectId);
    expect(key).not.toBeNull();
    expect(verifyPortalApiKeyForProject(db, projectId, key!)).toBe(true);
  });

  it('a wrong key does not verify', () => {
    setPortalApiKey(db, projectId);
    expect(verifyPortalApiKeyForProject(db, projectId, 'not-the-key')).toBe(false);
  });

  it('a project with no issued key verifies nothing', () => {
    expect(verifyPortalApiKeyForProject(db, projectId, 'anything')).toBe(false);
  });

  it('revokePortalApiKey clears it — the old key stops verifying', () => {
    const key = setPortalApiKey(db, projectId);
    expect(revokePortalApiKey(db, projectId)).toBe(true);
    expect(verifyPortalApiKeyForProject(db, projectId, key!)).toBe(false);
  });

  it('setPortalApiKey on an unknown project returns null', () => {
    expect(setPortalApiKey(db, 'does-not-exist')).toBeNull();
  });

  it('getProject exposes hasPortalAccess but never the raw hash', () => {
    setPortalApiKey(db, projectId);
    const project = getProject(db, projectId) as unknown as Record<string, unknown>;
    expect(project['hasPortalAccess']).toBe(true);
    expect(project['portalApiKeyHash']).toBeUndefined();
  });

  it('listProjects exposes hasPortalAccess but never the raw hash', () => {
    const all = listProjects(db) as unknown as Array<Record<string, unknown>>;
    const row = all.find((p) => p['id'] === projectId)!;
    expect(row['hasPortalAccess']).toBe(false);
    expect(row['portalApiKeyHash']).toBeUndefined();
  });

  it('createProject exposes hasPortalAccess but never the raw hash', () => {
    const created = createProject(db, {
      name: 'freshly-created',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/fresh',
      kind: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;
    expect(created['hasPortalAccess']).toBe(false);
    expect(created['portalApiKeyHash']).toBeUndefined();
  });

  it('updateProject exposes hasPortalAccess but never the raw hash after a key is issued', () => {
    setPortalApiKey(db, projectId);
    const updated = updateProject(db, projectId, {
      name: 'demo-renamed',
    } as unknown as Parameters<typeof updateProject>[2]) as unknown as Record<string, unknown>;
    expect(updated['hasPortalAccess']).toBe(true);
    expect(updated['portalApiKeyHash']).toBeUndefined();
  });
});

describe('createProject — runtime & role (Task 1.7)', () => {
  let db: DbClient;

  beforeEach(() => {
    db = createDb();
    // Migration 0005 auto-seeds a default local server named 'local' when no
    // is_local=1 row exists yet — this insert would collide on that name if
    // this test also called it 'local', so it's named distinctly here.
    db.insert(schema.servers)
      .values({
        id: 'srv1',
        name: 'test-local',
        host: '127.0.0.1',
        isLocal: true,
        profile: 'owner',
      })
      .run();
    db.insert(schema.servers)
      .values({
        id: 'srv-remote-owner',
        name: 'remote-owner',
        host: '203.0.113.10',
        isLocal: false,
        profile: 'owner',
      })
      .run();
    db.insert(schema.servers)
      .values({
        id: 'srv-guest',
        name: 'guest',
        host: '203.0.113.20',
        isLocal: false,
        profile: 'guest',
      })
      .run();
  });

  it('creates a python worker project: kind=node, appRuntime=python, role=worker', () => {
    const created = createProject(db, {
      name: 'telegram-bot',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/bot',
      runtime: 'python',
      role: 'worker',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['kind']).toBe('node');
    expect(created['appRuntime']).toBe('python');
    expect(created['role']).toBe('worker');
  });

  it('defaults role to web when omitted', () => {
    const created = createProject(db, {
      name: 'plain-node',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/plain',
      runtime: 'node',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['role']).toBe('web');
  });

  it('derives appRuntime from kind when runtime is omitted (static)', () => {
    const created = createProject(db, {
      name: 'static-site',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/static',
      kind: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['appRuntime']).toBe('static');
    expect(created['kind']).toBe('static');
  });

  it('derives appRuntime from kind when runtime is omitted (node)', () => {
    const created = createProject(db, {
      name: 'node-site',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/node-site',
      kind: 'node',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['appRuntime']).toBe('node');
  });

  it('assigns a unixUser to a python worker on a remote OWNER server', () => {
    const created = createProject(db, {
      name: 'remote-bot',
      serverId: 'srv-remote-owner',
      repoUrl: 'https://github.com/acme/remote-bot',
      runtime: 'python',
      role: 'worker',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['unixUser']).toBe('fd-remote-bot');
  });

  it('assigns a unixUser to a plain node project on a remote OWNER server (unchanged behavior)', () => {
    const created = createProject(db, {
      name: 'remote-node',
      serverId: 'srv-remote-owner',
      repoUrl: 'https://github.com/acme/remote-node',
      kind: 'node',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['unixUser']).toBe('fd-remote-node');
  });

  it('never assigns a unixUser to a static project, even on a remote OWNER server', () => {
    const created = createProject(db, {
      name: 'remote-static',
      serverId: 'srv-remote-owner',
      repoUrl: 'https://github.com/acme/remote-static',
      runtime: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['unixUser']).toBeNull();
  });

  // ── QA F-22 (2026-08-29) ────────────────────────────────────────────────
  // Раньше здесь стояло «never assigns a unixUser on the local server»: юзер не
  // выдавался при `!server.isLocal`, с комментарием «local dev doesn't
  // provision users». Но `is_local` — это «панель на этом же хосте», то есть
  // ДЕФОЛТНАЯ установка продукта, и на стенде 148.253.209.181 она давала юниты
  // с `User=frostdeploy`: сайт работал от учётной записи панели и мог прочитать
  // её ключ шифрования. Признак dev-машины теперь отдельный и явный.
  it('assigns a unixUser on the LOCAL owner server too — is_local is not a dev machine (F-22)', () => {
    const created = createProject(db, {
      name: 'local-bot',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/local-bot',
      runtime: 'python',
      role: 'worker',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['unixUser']).toBe('fd-local-bot');
  });

  it('never assigns a unixUser to a static project on the local server (F-22)', () => {
    const created = createProject(db, {
      name: 'local-static',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/local-static',
      runtime: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['unixUser']).toBeNull();
  });

  describe('dev machine opt-out (F-22)', () => {
    let savedNodeEnv: string | undefined;
    let savedDevCors: string | undefined;

    beforeEach(() => {
      savedNodeEnv = process.env.NODE_ENV;
      savedDevCors = process.env.FD_DEV_CORS;
    });

    afterEach(() => {
      if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = savedNodeEnv;
      if (savedDevCors === undefined) delete process.env.FD_DEV_CORS;
      else process.env.FD_DEV_CORS = savedDevCors;
    });

    it('skips the per-site user on a developer machine (FD_DEV_CORS=1, non-production)', () => {
      process.env.NODE_ENV = 'development';
      process.env.FD_DEV_CORS = '1';

      const created = createProject(db, {
        name: 'dev-bot',
        serverId: 'srv1',
        repoUrl: 'https://github.com/acme/dev-bot',
        runtime: 'node',
      } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

      expect(created['unixUser']).toBeNull();
    });

    // Тот же флаг в продакшне не имеет права ослабить установку — общая форма
    // всех dev-переключателей платформы (csrf.ts, portal session-cookie.ts).
    it('ignores the dev flag entirely when NODE_ENV=production', () => {
      process.env.NODE_ENV = 'production';
      process.env.FD_DEV_CORS = '1';

      const created = createProject(db, {
        name: 'prod-bot',
        serverId: 'srv1',
        repoUrl: 'https://github.com/acme/prod-bot',
        runtime: 'node',
      } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

      expect(created['unixUser']).toBe('fd-prod-bot');
    });
  });

  it('never assigns a unixUser on a GUEST server, even for a python worker', () => {
    const created = createProject(db, {
      name: 'guest-bot',
      serverId: 'srv-guest',
      repoUrl: 'https://github.com/acme/guest-bot',
      runtime: 'python',
      role: 'worker',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as Record<string, unknown>;

    expect(created['unixUser']).toBeNull();
  });
});

describe('updateProject — runtime & role (Task 1.7)', () => {
  let db: DbClient;
  let projectId: string;

  beforeEach(() => {
    db = createDb();
    projectId = seedProject(db);
  });

  it('persists an updated runtime/role without colliding with the DB runtime (systemd|docker) column', () => {
    const updated = updateProject(db, projectId, {
      runtime: 'python',
      role: 'worker',
    } as unknown as Parameters<typeof updateProject>[2]) as unknown as Record<string, unknown>;

    expect(updated['appRuntime']).toBe('python');
    expect(updated['role']).toBe('worker');
    // The unrelated systemd|docker execution-mechanism column is untouched.
    expect(updated['runtime']).toBe('systemd');
  });
});

describe("createProject — default 'app' service (Task 10)", () => {
  let db: DbClient;

  beforeEach(() => {
    db = createDb();
    db.insert(schema.servers)
      .values({
        id: 'srv1',
        name: 'test-local',
        host: '127.0.0.1',
        isLocal: true,
        profile: 'owner',
      })
      .run();
  });

  it("creates exactly one 'app' service row mirroring the project's fields (Task 2 backfill mapping)", () => {
    const created = createProject(db, {
      name: 'mirror-me',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/mirror-me',
      kind: 'node',
      runtime: 'node',
      role: 'web',
      buildCmd: 'npm run build',
      startCmd: 'node server.js',
      outputDir: 'build',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as { id: string };

    const rows = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, created.id))
      .all();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'app',
      runtime: 'node',
      role: 'web',
      buildCmd: 'npm run build',
      startCmd: 'node server.js',
      outputDir: 'build',
      install: 'auto',
      healthcheckPath: '/',
      serviceName: 'fd-mirror-me',
      port: null,
    });
  });

  /**
   * Дефект A2 живого деплоя InstaSlider (2026-09-01). Мастер знает имя
   * primary-сервиса из `frostdeploy.json` (`services[0]` = `web`), но строка
   * собственного сервиса проекта заводилась ЖЁСТКО под именем `app`. Дальше
   * деплой видел в файле `web`, которого в БД нет, заводил ЧЕТВЁРТУЮ строку, а
   * `app` уносил в teardown — но teardown отложен до успеха деплоя, и первый
   * же неудачный деплой оставлял мёртвого двойника в БД навсегда. Он же сдвигал
   * порядок строк и через это воровал платформенный адрес (дефект A1).
   */
  it('заводит собственный сервис проекта под именем из frostdeploy.json, а не под «app»', () => {
    const created = createProject(db, {
      name: 'instaslider',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/instaslider',
      kind: 'node',
      runtime: 'node',
      role: 'web',
      startCmd: 'pnpm --filter web start',
      primaryServiceName: 'web',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as { id: string };

    const rows = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, created.id))
      .all();

    expect(rows).toHaveLength(1);
    expect(rows[0]?.name).toBe('web');
    // Юнит — по-прежнему `fd-<проект>` без суффикса: это ЖИВОЕ имя
    // собственного сервиса проекта (D-P2-3), переименовывать его нельзя.
    expect(rows[0]?.serviceName).toBe('fd-instaslider');
    // Первый в файле — значит первый и по порядку разрешения (инвариант 19).
    expect(rows[0]?.sortOrder).toBe(0);
  });

  /**
   * Шов, на котором дефект A2 и жил: `createProject` заводит строку, а
   * `resolveServices` на первом деплое сверяет её с `frostdeploy.json`. Раньше
   * строка называлась `app`, файл говорил `web` — и деплой заводил ЧЕТВЁРТЫЙ
   * сервис, а `app` уносил в teardown. Teardown отложен до успеха деплоя
   * (`runTeardown` в `server/src/pipeline/deploy-pipeline.ts`), поэтому на
   * упавшем деплое — а первый деплой InstaSlider упал по своей причине —
   * мёртвый дубль оставался в БД навсегда и сдвигал порядок строк.
   */
  it('мастер + frostdeploy.json: первый деплой ничего не создаёт и ничего не сносит', () => {
    const created = createProject(db, {
      name: 'instaslider',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/instaslider',
      kind: 'node',
      runtime: 'node',
      role: 'web',
      startCmd: 'pnpm --filter web start',
      primaryServiceName: 'web',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as {
      id: string;
      name: string;
    };

    // Остальные сервисы мастер заводит через POST /:id/services — здесь важны
    // только их имена и порядок, поэтому строки вставляем напрямую.
    for (const [i, name] of ['api', 'worker'].entries()) {
      db.insert(schema.services)
        .values({
          projectId: created.id,
          serverId: 'srv1',
          name,
          runtime: 'node',
          role: name === 'worker' ? 'worker' : 'web',
          serviceName: `fd-instaslider-${name}`,
          startCmd: `node ${name}.js`,
          sortOrder: i + 1,
        })
        .run();
    }

    const file: FrostdeployConfig = {
      services: [
        { name: 'web', runtime: 'node', run: { command: 'pnpm --filter web start' } },
        { name: 'api', runtime: 'node', run: { command: 'node api.js' } },
        { name: 'worker', runtime: 'node', role: 'worker', run: { command: 'node worker.js' } },
      ],
    };

    const rows = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, created.id))
      .orderBy(schema.services.sortOrder)
      .all();

    const resolved = resolveServices(
      { name: created.name, defaults: {} as never },
      rows as never,
      file,
    );

    expect(resolved.mode).toBe('multi');
    expect(resolved.services.map((s) => s.name)).toEqual(['web', 'api', 'worker']);
    expect(resolved.services.map((s) => s.action)).toEqual(['keep', 'keep', 'keep']);
    expect(resolved.teardown).toEqual([]);
    // Юнит собственного сервиса проекта не переименовывается (D-P2-3).
    expect(resolved.services[0]?.serviceName).toBe('fd-instaslider');
  });

  it("без primaryServiceName имя строки остаётся 'app' (поведение по умолчанию)", () => {
    const created = createProject(db, {
      name: 'no-config',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/no-config',
      kind: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as { id: string };

    const row = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, created.id))
      .get();

    expect(row?.name).toBe('app');
  });

  it("the 'app' service serviceName is fd-<project> — no -app suffix (D-P2-3)", () => {
    const created = createProject(db, {
      name: 'legacy-shape',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/legacy-shape',
      kind: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as { id: string };

    const row = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, created.id))
      .get();

    expect(row?.serviceName).toBe('fd-legacy-shape');
  });

  it('a python worker project gets a service row with runtime=python, role=worker', () => {
    const created = createProject(db, {
      name: 'py-worker',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/py-worker',
      runtime: 'python',
      role: 'worker',
      startCmd: 'python worker.py',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as { id: string };

    const row = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, created.id))
      .get();

    expect(row?.runtime).toBe('python');
    expect(row?.role).toBe('worker');
  });
});

describe('deleteProject — multiservice teardown (Task 10)', () => {
  let db: DbClient;

  beforeEach(() => {
    execShellMock.mockClear();
    getExecutorMock.mockClear();
    (fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>).mockClear();
    resolvePrivateKey.mockClear();
    db = createDb();
    db.insert(schema.servers)
      .values({
        id: 'srv-owner',
        name: 'owner-server',
        host: '203.0.113.10',
        isLocal: false,
        profile: 'owner',
      })
      .run();
  });

  /** Seeds a project (via createProject, so its 'app' row exists) plus extra service rows. */
  function seedMultiServiceProject(name: string) {
    const created = createProject(db, {
      name,
      serverId: 'srv-owner',
      repoUrl: `https://github.com/acme/${name}`,
      kind: 'node',
      runtime: 'node',
      startCmd: 'node server.js',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as { id: string };

    db.insert(schema.services)
      .values([
        {
          projectId: created.id,
          serverId: 'srv-owner',
          name: 'api',
          runtime: 'node',
          serviceName: `fd-${name}-api`,
        },
        {
          projectId: created.id,
          serverId: 'srv-owner',
          name: 'site',
          runtime: 'static',
          serviceName: `fd-${name}-site`,
        },
      ])
      .run();

    return created.id;
  }

  it('removeUnit is called once per NON-static service, and never for static ones', async () => {
    const projectId = seedMultiServiceProject('multi-app');

    const result = await deleteProject(db, projectId, resolvePrivateKey);

    expect(result).toBe(true);
    // 'app' (node) + 'api' (node) get removeUnit; 'site' (static) does not.
    //
    // removeUnit and removeProjectUser now go through the root-owned validating
    // helpers in argv form (exec), so only the final `rm -rf` of baseDir is
    // still a shell string (AUDIT C-3).
    const execMock = fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>;
    const argvCalls = execMock.mock.calls.map((c) => (c[1] as string[]).join(' '));

    expect(argvCalls.some((a) => a.includes('--remove fd-multi-app'))).toBe(true);
    expect(argvCalls.some((a) => a.includes('--remove fd-multi-app-api'))).toBe(true);
    expect(argvCalls.some((a) => a.includes('fd-multi-app-site'))).toBe(false);
    // The per-site unix user is torn down through fd-create-user --remove.
    expect(argvCalls.some((a) => a.includes('fd-create-user --remove'))).toBe(true);
    // Exactly one shell command remains: the baseDir rm -rf.
    expect(execShellMock).toHaveBeenCalledTimes(1);
    expect(String(execShellMock.mock.calls[0]![0])).toMatch(/rm -rf/);
  });

  it('cascades: all of the project’s services rows are gone after delete', async () => {
    const projectId = seedMultiServiceProject('cascade-me');

    await deleteProject(db, projectId, resolvePrivateKey);

    const remaining = db
      .select()
      .from(schema.services)
      .where(eq(schema.services.projectId, projectId))
      .all();
    expect(remaining).toEqual([]);
  });

  it('deletes the project row and returns true', async () => {
    const projectId = seedMultiServiceProject('gone-project');

    const result = await deleteProject(db, projectId, resolvePrivateKey);

    expect(result).toBe(true);
    expect(
      db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get(),
    ).toBeUndefined();
  });

  it('returns false for an unknown project', async () => {
    expect(await deleteProject(db, 'does-not-exist', resolvePrivateKey)).toBe(false);
  });

  /**
   * Task П6, финальное ревью F1. `databases.project_id` is `on delete
   * cascade`, so deleting the project would take the ROW quietly — while
   * `fdb_<slug>` and its role stayed on the server forever: outside the panel,
   * outside the nightly backup (the agent's PG_DATABASES is built from those
   * very rows), and invisible in the UI. And because `fd-db --create` is
   * idempotent by design, the next project with the SAME name would ADOPT that
   * database and start serving somebody else's rows as its own.
   *
   * Refusing is fail-safe: the destructive path stays where its password
   * re-auth is (DELETE /:id/database), and it costs the owner one extra click.
   */
  it('refuses to delete a project that still owns a managed database', async () => {
    const projectId = seedMultiServiceProject('has-db');
    db.insert(schema.databases)
      .values({
        projectId,
        serverId: 'srv-owner',
        slug: 'has-db',
        dbName: 'fdb_has_db',
        dbUser: 'fdb_has_db',
        passwordEnc: 'v1.kid.ciphertext',
        status: 'ready',
      })
      .run();

    await expect(deleteProject(db, projectId, resolvePrivateKey)).rejects.toMatchObject({
      code: 'DATABASE_EXISTS',
    });

    // Refused BEFORE anything destructive: no unit removed, no rm -rf, and the
    // project row is still there. A half-deleted project with an orphaned
    // database is precisely the state this check exists to make unreachable.
    expect(execShellMock).not.toHaveBeenCalled();
    expect(fakeExecutor.exec).not.toHaveBeenCalled();
    expect(
      db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).get(),
    ).toBeDefined();
  });

  /**
   * PLT-F19, живой прогон 2026-09-03. У СТАТИЧЕСКОГО проекта колонка
   * `unix_user` всегда NULL (`perSiteUserEligible` требует процессного
   * сервиса) — но учётка у него есть: её заводит изоляция сборки, которой
   * хватает шага install/build, а он у Astro/Vite есть. Условие
   * `if (project.unixUser)` такой аккаунт не снимало никогда, и на 157 после
   * удаления проекта остались юзер и группа `fd-plt6-astro`.
   *
   * Второго шанса нет: `uninstall --purge` выводит имена из юнитов и каталогов
   * сайтов, а у удалённого проекта нет ни того, ни другого.
   */
  it('снимает сборочную учётку статического проекта, у которого unix_user пуст', async () => {
    const created = createProject(db, {
      name: 'plt6-astro',
      serverId: 'srv-owner',
      repoUrl: 'https://github.com/acme/plt6-astro',
      kind: 'static',
      runtime: 'static',
    } as unknown as Parameters<typeof createProject>[1]) as unknown as {
      id: string;
      unixUser: string | null;
    };

    // Предпосылка находки, а не украшение теста: если однажды статике начнут
    // писать unix_user, регрессия исчезнет вместе со смыслом проверки.
    expect(created.unixUser).toBeNull();

    await deleteProject(db, created.id, resolvePrivateKey);

    const execMock = fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>;
    const argvCalls = execMock.mock.calls.map((c) => (c[1] as string[]).join(' '));
    expect(argvCalls.some((a) => a.includes('--remove fd-plt6-astro'))).toBe(true);
    // И имя ровно то же, что строкой выше отдано --build-reclaim: обе половины
    // делят один аккаунт, разъехаться им нельзя.
    expect(argvCalls.some((a) => a.includes('--build-reclaim fd-plt6-astro'))).toBe(true);
  });

  it('deletes normally once the database row is gone', async () => {
    const projectId = seedMultiServiceProject('had-db');
    db.insert(schema.databases)
      .values({
        projectId,
        serverId: 'srv-owner',
        slug: 'had-db',
        dbName: 'fdb_had_db',
        dbUser: 'fdb_had_db',
        passwordEnc: 'v1.kid.ciphertext',
        status: 'ready',
      })
      .run();
    db.delete(schema.databases).where(eq(schema.databases.projectId, projectId)).run();

    expect(await deleteProject(db, projectId, resolvePrivateKey)).toBe(true);
  });
});

/**
 * §9.7: `GET /:id/env` отдавал только `serviceId` — «общая или своя», — и
 * законная платформенная строка (`DATABASE_URL` управляемой базы) была
 * неотличима от набранной владельцем руками.
 */
describe('getProjectEnvVars — происхождение строки (§9.7)', () => {
  let db: DbClient;
  let projectId: string;

  beforeEach(() => {
    db = createDb();
    projectId = seedProject(db);
  });

  const insertDatabaseRow = () =>
    db
      .insert(schema.databases)
      .values({
        projectId,
        serverId: 'srv1',
        slug: 'demo',
        dbName: 'fdb_demo',
        dbUser: 'fdb_demo',
        passwordEnc: 'v1.kid.ciphertext',
        status: 'ready',
      })
      .run();

  it('DATABASE_URL проекта с управляемой базой — платформенная строка', () => {
    insertDatabaseRow();
    setProjectEnvVars(db, projectId, [
      { key: 'DATABASE_URL', value: 'postgres://fdb_demo@127.0.0.1/fdb_demo', isSecret: true },
    ]);

    const vars = getProjectEnvVars(db, projectId);
    expect(vars.find((v) => v.key === 'DATABASE_URL')?.origin).toBe('platform');
  });

  // Без строки `databases` тот же ключ мог написать только владелец — и вот
  // о нём предупреждать как раз НУЖНО (дефект A3: dev-`.env` с чужим
  // DATABASE_URL увёл сервисы в crash-loop).
  it('тот же ключ без управляемой базы — строка владельца', () => {
    setProjectEnvVars(db, projectId, [
      { key: 'DATABASE_URL', value: 'postgres://dev@localhost/dev', isSecret: true },
    ]);

    expect(getProjectEnvVars(db, projectId).find((v) => v.key === 'DATABASE_URL')?.origin).toBe(
      'owner',
    );
  });

  it('обычные переменные всегда owner, включая ключ из платформенного пространства имён', () => {
    insertDatabaseRow();
    setProjectEnvVars(db, projectId, [
      { key: 'API_URL', value: 'https://api.example.com', isSecret: false },
      { key: 'FD_SHARED_DIR', value: '/mnt/data', isSecret: false },
      { key: 'PORT', value: '3000', isSecret: false },
    ]);

    const origins = Object.fromEntries(
      getProjectEnvVars(db, projectId).map((v) => [v.key, v.origin]),
    );
    expect(origins).toEqual({ API_URL: 'owner', FD_SHARED_DIR: 'owner', PORT: 'owner' });
  });
});
