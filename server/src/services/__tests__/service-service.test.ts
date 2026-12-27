import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { eq } from 'drizzle-orm';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects, services, envVariables } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor } from '../../lib/executor/index.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

// service-service mirrors deleteProject's executor pattern for unit removal
// on OWNER servers — stub it out so tests never shell out for real, and so
// we can assert exactly which units were torn down.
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

const resolvePrivateKey = vi.fn(async () => 'fake-key');

import {
  listServices,
  createService,
  updateService,
  reorderServices,
  deleteService,
  getServiceUnitStatus,
  locateServiceUnit,
} from '../service-service.js';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedProject(
  db: DbClient,
  opts: { serverId?: string; profile?: 'owner' | 'guest'; name?: string } = {},
): { projectId: string; serverId: string } {
  const serverId = opts.serverId ?? 'srv1';
  db.insert(servers)
    .values({
      id: serverId,
      name: serverId,
      host: '203.0.113.10',
      isLocal: false,
      profile: opts.profile ?? 'owner',
    })
    .run();
  const project = db
    .insert(projects)
    .values({
      name: opts.name ?? 'demo',
      serverId,
      repoUrl: 'https://github.com/acme/demo',
      kind: 'node',
      baseDir: '/srv/frostdeploy/demo',
      serviceName: 'fd-demo',
    })
    .returning({ id: projects.id })
    .get();
  return { projectId: project.id, serverId };
}

/** Inserts a services row directly (bypassing createService) for fixture setup. */
function insertService(
  db: DbClient,
  projectId: string,
  serverId: string,
  overrides: Partial<typeof services.$inferInsert> = {},
) {
  return db
    .insert(services)
    .values({
      projectId,
      serverId,
      name: 'app',
      runtime: 'node',
      serviceName: 'fd-demo',
      ...overrides,
    })
    .returning()
    .get();
}

beforeEach(() => {
  execShellMock.mockClear();
  // removeUnit/user helpers use exec() now — clear it too, or assertions leak
  // across cases (a static-service test saw the previous test's call).
  (fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>).mockClear();
  getExecutorMock.mockClear();
  resolvePrivateKey.mockClear();
});

describe('listServices', () => {
  // Порядок разрешения (`serviceResolveOrder`): `sort_order`, затем
  // `created_at`, `rowid`. Строки здесь заводятся без `sortOrder` — у всех
  // дефолтный 0, поэтому порядок «старейшая первой», как и до колонки.
  it('returns a project’s services in resolve order (equal sort_order → oldest first)', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    insertService(db, projectId, serverId, { name: 'worker', serviceName: 'fd-demo-worker' });

    const rows = listServices(db, projectId);
    expect(rows.map((r) => r.name)).toEqual(['app', 'worker']);
  });

  it('returns an empty array for a project with no services', () => {
    const db = makeDb();
    const { projectId } = seedProject(db);
    expect(listServices(db, projectId)).toEqual([]);
  });
});

describe('createService', () => {
  it('creates fd-<project>-<name> for a non-app service', () => {
    const db = makeDb();
    const { projectId } = seedProject(db, { name: 'shop' });

    const created = createService(db, {
      projectId,
      name: 'api',
      runtime: 'node',
    });

    expect(created.serviceName).toBe('fd-shop-api');
    expect(created.name).toBe('api');
    expect(created.role).toBe('web');
    expect(created.install).toBe('auto');
    expect(created.healthcheckPath).toBe('/');
    expect(created.port).toBeNull();
  });

  it('D-P2-3: an "app" service gets fd-<project> (no -app suffix)', () => {
    const db = makeDb();
    const { projectId } = seedProject(db, { name: 'shop' });

    const created = createService(db, { projectId, name: 'app', runtime: 'static' });

    expect(created.serviceName).toBe('fd-shop');
  });

  it('accepts optional fields (rootDir, buildCmd, domain, resources, etc.)', () => {
    const db = makeDb();
    const { projectId } = seedProject(db, { name: 'shop' });

    const created = createService(db, {
      projectId,
      name: 'worker',
      runtime: 'python',
      role: 'worker',
      rootDir: 'services/worker',
      buildCmd: 'pip install -r requirements.txt',
      startCmd: 'python worker.py',
      memMax: '512M',
      cpuQuota: '50%',
      limitNofile: 4096,
      extraPath: '/usr/local/bin',
      pythonVersion: '3.12',
    });

    expect(created.rootDir).toBe('services/worker');
    expect(created.buildCmd).toBe('pip install -r requirements.txt');
    expect(created.startCmd).toBe('python worker.py');
    expect(created.role).toBe('worker');
    expect(created.memMax).toBe('512M');
    expect(created.cpuQuota).toBe('50%');
    expect(created.limitNofile).toBe(4096);
    expect(created.extraPath).toBe('/usr/local/bin');
    expect(created.pythonVersion).toBe('3.12');
  });

  it('rejects a name that is not a DNS label', () => {
    const db = makeDb();
    const { projectId } = seedProject(db);

    expect(() => createService(db, { projectId, name: 'Api', runtime: 'node' })).toThrow();
    expect(() => createService(db, { projectId, name: '-api', runtime: 'node' })).toThrow();
    expect(() => createService(db, { projectId, name: 'api_v2', runtime: 'node' })).toThrow();
    // §3.51: хвостовой дефис проходил старый `^[a-z0-9][a-z0-9-]*$`, но меткой
    // DNS не является — `serviceAddress` не выдавал такому сервису адреса и
    // молчал об этом. Правило теперь стоит на входе, зеркально
    // `serviceNameSchema` (packages/shared/src/validators/service.ts).
    expect(() => createService(db, { projectId, name: 'api-', runtime: 'node' })).toThrow();
  });

  // Ужесточение — только для НОВЫХ имён: имя лежит в имени systemd-юнита на
  // чужом сервере. Строка, заведённая до правки, обязана и читаться, и
  // патчиться, и сноситься по-прежнему.
  it('§3.51: уже существующий сервис с хвостовым дефисом не ломается', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const legacy = insertService(db, projectId, serverId, {
      name: 'api-',
      serviceName: 'fd-demo-api-',
    });

    expect(listServices(db, projectId).map((r) => r.name)).toContain('api-');
    expect(updateService(db, legacy.id, { buildCmd: 'npm run build' })?.name).toBe('api-');
  });

  it('rejects a name longer than 32 characters', () => {
    const db = makeDb();
    const { projectId } = seedProject(db);
    const longName = 'a'.repeat(33);

    expect(() => createService(db, { projectId, name: longName, runtime: 'node' })).toThrow();
  });

  it('rejects a duplicate name within the same project with a readable error', () => {
    const db = makeDb();
    const { projectId } = seedProject(db);
    createService(db, { projectId, name: 'api', runtime: 'node' });

    expect(() => createService(db, { projectId, name: 'api', runtime: 'node' })).toThrow(
      /already exists/,
    );
  });

  it('allows the same name across two different projects', () => {
    const db = makeDb();
    const { projectId: p1 } = seedProject(db, { name: 'shop' });
    const { projectId: p2 } = seedProject(db, { serverId: 'srv2', name: 'blog' });

    createService(db, { projectId: p1, name: 'api', runtime: 'node' });
    const second = createService(db, { projectId: p2, name: 'api', runtime: 'node' });

    expect(second.serviceName).toBe('fd-blog-api');
  });

  it('enforces a maximum of 10 services per project with a readable error', () => {
    const db = makeDb();
    const { projectId } = seedProject(db);
    for (let i = 0; i < 10; i++) {
      createService(db, { projectId, name: `svc${i}`, runtime: 'node' });
    }

    expect(() => createService(db, { projectId, name: 'svc10', runtime: 'node' })).toThrow(
      /maximum of 10/,
    );
  });

  it('throws for an unknown project', () => {
    const db = makeDb();
    expect(() =>
      createService(db, { projectId: 'does-not-exist', name: 'api', runtime: 'node' }),
    ).toThrow(/not found/);
  });
});

describe('updateService', () => {
  it('patches rootDir/buildCmd/startCmd/outputDir/healthcheckPath/install/domain/resources', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'api', serviceName: 'fd-demo-api' });

    const updated = updateService(db, svc.id, {
      rootDir: 'apps/api',
      buildCmd: 'npm ci',
      startCmd: 'node server.js',
      outputDir: 'build',
      healthcheckPath: '/healthz',
      install: 'pnpm',
      domain: 'api.example.com',
      memMax: '1G',
      cpuQuota: '100%',
      limitNofile: 8192,
      extraPath: '/opt/bin',
      nodeVersion: '20',
    });

    expect(updated).toMatchObject({
      rootDir: 'apps/api',
      buildCmd: 'npm ci',
      startCmd: 'node server.js',
      outputDir: 'build',
      healthcheckPath: '/healthz',
      install: 'pnpm',
      domain: 'api.example.com',
      memMax: '1G',
      cpuQuota: '100%',
      limitNofile: 8192,
      extraPath: '/opt/bin',
      nodeVersion: '20',
    });
  });

  it('rejects changing name with a readable error', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'api' });

    expect(() => updateService(db, svc.id, { name: 'renamed' })).toThrow(
      /name.*cannot be changed/i,
    );
  });

  it('rejects changing runtime with a readable error', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { runtime: 'node' });

    expect(() => updateService(db, svc.id, { runtime: 'python' })).toThrow(
      /runtime.*cannot be changed/i,
    );
  });

  it('rejects changing role with a readable error', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { role: 'web' });

    expect(() => updateService(db, svc.id, { role: 'worker' })).toThrow(/role.*cannot be changed/i);
  });

  it('allows passing name/runtime/role back unchanged (read-modify-write)', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, {
      name: 'api',
      runtime: 'node',
      role: 'web',
    });

    expect(() =>
      updateService(db, svc.id, { name: 'api', runtime: 'node', role: 'web', domain: 'x.test' }),
    ).not.toThrow();
  });

  it('returns null for an unknown service', () => {
    const db = makeDb();
    expect(updateService(db, 'does-not-exist', { domain: 'x.test' })).toBeNull();
  });
});

/**
 * MS-F10. Правка настроек уже развёрнутого сервиса не меняет ни SHA, ни
 * переменные, ни статус — и пропуск сборки по совпадению SHA терял её молча:
 * зелёный success за 0 мс, сервис работает по старым настройкам. Флаг ставит
 * `updateService`, снимает успешное развёртывание.
 */
describe('updateService помечает конфиг грязным (MS-F10)', () => {
  it('любая правка из PATCHABLE_FIELDS поднимает флаг', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    expect(db.select().from(services).where(eq(services.id, svc.id)).get()!.configDirty).toBe(
      false,
    );

    updateService(db, svc.id, { buildCmd: 'npm run build:prod' });

    expect(db.select().from(services).where(eq(services.id, svc.id)).get()!.configDirty).toBe(true);
  });

  it('поднимает и на смене rootDir — она тоже меняет то, что уедет на машину', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });

    updateService(db, svc.id, { rootDir: 'apps/web' });

    expect(db.select().from(services).where(eq(services.id, svc.id)).get()!.configDirty).toBe(true);
  });
});

describe('deleteService', () => {
  it('removes the unit (owner server, process runtime) and the row', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const worker = insertService(db, projectId, serverId, {
      name: 'worker',
      runtime: 'node',
      serviceName: 'fd-demo-worker',
    });

    const result = await deleteService(db, worker.id, resolvePrivateKey);

    expect(result).toBe(true);
    expect(db.select().from(services).where(eq(services.id, worker.id)).get()).toBeUndefined();
    expect(getExecutorMock).toHaveBeenCalledTimes(1);
    // removeUnit now goes through the root-owned validating helper via exec()
    // (argv form), not a shell string — see AUDIT C-3 / scripts/fd-install-unit.
    const execMockLocal = fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>;
    expect(execMockLocal.mock.calls[0]![1]).toEqual([
      '/usr/local/lib/frostdeploy/fd-install-unit',
      '--remove',
      'fd-demo-worker',
    ]);
  });

  /**
   * MS-F8 (живой прогон MS-6, 2026-09-05). Юнит снимался, строка уходила,
   * env-переменные уносил каскад ВНЕШНЕГО ключа — а КОПИЯ тех же значений на
   * диске оставалась: `shared/env/worker2.env` пережил удаление сервиса.
   * Лежит она там, где её видит группа проекта, то есть остальные его сервисы.
   * Для воркера из фикстуры это пара служебных переменных, для настоящего
   * сервиса — его секреты, которые владелец считает удалёнными.
   */
  it('удаляет и env-файл сервиса, не только юнит', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const worker = insertService(db, projectId, serverId, {
      name: 'worker2',
      runtime: 'node',
      serviceName: 'fd-demo-worker2',
    });

    await deleteService(db, worker.id, resolvePrivateKey);

    const execMockLocal = fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>;
    const rm = execMockLocal.mock.calls.find((call) => call[0] === 'rm');
    expect(rm).toBeDefined();
    // Путь строится тем же `serviceEnvPath`, которым его писал деплой, — по
    // ИМЕНИ сервиса, а не по имени юнита.
    expect(rm![1]).toEqual(['-f', '/srv/frostdeploy/demo/shared/env/worker2.env']);
  });

  it('does not call removeUnit for a static service', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const staticSvc = insertService(db, projectId, serverId, {
      name: 'site',
      runtime: 'static',
      serviceName: 'fd-demo-site',
    });

    await deleteService(db, staticSvc.id, resolvePrivateKey);

    expect(execShellMock).not.toHaveBeenCalled();
    // Юнита у статики нет — снимать нечего. Уборка env-файла при этом идёт
    // (MS-F8): `rm -f` идемпотентен, а гадать, писал деплой файл или нет, —
    // ровно тот способ рассуждать, из-за которого след и оставался.
    const calls = (fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.some((call) => String(call[1]?.[0]).includes('fd-install-unit'))).toBe(false);
  });

  it('does not touch the executor for a guest server', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { profile: 'guest' });
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const second = insertService(db, projectId, serverId, {
      name: 'worker',
      serviceName: 'fd-demo-worker',
    });

    await deleteService(db, second.id, resolvePrivateKey);

    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('refuses to delete the LAST service of a project with a readable error', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const only = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });

    await expect(deleteService(db, only.id, resolvePrivateKey)).rejects.toThrow(/last service/i);
    expect(db.select().from(services).where(eq(services.id, only.id)).get()).toBeDefined();
  });

  it('returns false for an unknown service', async () => {
    const db = makeDb();
    expect(await deleteService(db, 'does-not-exist', resolvePrivateKey)).toBe(false);
  });

  it('cascades: deleting a service removes its scoped env rows (FK cascade)', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const worker = insertService(db, projectId, serverId, {
      name: 'worker',
      serviceName: 'fd-demo-worker',
    });

    db.insert(envVariables)
      .values({
        projectId,
        serviceId: worker.id,
        key: 'WORKER_ONLY',
        encryptedValue: 'ciphertext',
        isSecret: false,
      })
      .run();
    db.insert(envVariables)
      .values({
        projectId,
        serviceId: null,
        key: 'SHARED',
        encryptedValue: 'ciphertext',
        isSecret: false,
      })
      .run();

    await deleteService(db, worker.id, resolvePrivateKey);

    const remaining = db
      .select()
      .from(envVariables)
      .where(eq(envVariables.projectId, projectId))
      .all();
    expect(remaining.map((r) => r.key)).toEqual(['SHARED']);
  });
});

describe('getServiceUnitStatus', () => {
  it('queries the executor for an owner-server process service', async () => {
    execShellMock.mockClear();
    const execMock = fakeExecutor.exec as unknown as ReturnType<typeof vi.fn>;
    execMock.mockResolvedValueOnce({
      stdout:
        'NRestarts=1\nMemoryCurrent=10485760\nActiveState=active\nSubState=running\nActiveEnterTimestamp=Thu 2024-01-01 10:00:00 UTC',
      stderr: '',
      exitCode: 0,
    });
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });

    const result = await getServiceUnitStatus(db, svc, resolvePrivateKey);

    expect(getExecutorMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      unit: {
        activeState: 'active',
        subState: 'running',
        nRestarts: 1,
        memoryBytes: 10_485_760,
        activeSince: 'Thu 2024-01-01 10:00:00 UTC',
      },
    });
  });

  it('returns { unit: null, reason: "static" } for a static service without touching the executor', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'site', runtime: 'static' });

    const result = await getServiceUnitStatus(db, svc, resolvePrivateKey);

    expect(result).toEqual({ unit: null, reason: 'static' });
    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('returns { unit: null, reason: "guest" } for a guest server without touching the executor', async () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { profile: 'guest' });
    const svc = insertService(db, projectId, serverId, { name: 'app', runtime: 'node' });

    const result = await getServiceUnitStatus(db, svc, resolvePrivateKey);

    expect(result).toEqual({ unit: null, reason: 'guest' });
    expect(getExecutorMock).not.toHaveBeenCalled();
  });

  it('propagates an executor/connection failure to the caller', async () => {
    getExecutorMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED 203.0.113.10:22'));
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const svc = insertService(db, projectId, serverId, { name: 'app', runtime: 'node' });

    await expect(getServiceUnitStatus(db, svc, resolvePrivateKey)).rejects.toThrow(/ECONNREFUSED/);
  });
});

/**
 * §9.6: `sort_order` писал ТОЛЬКО деплой, из позиции сервиса в `services[]`
 * файла. У проекта без `frostdeploy.json` (поток мастера) сменить primary —
 * то есть перенести платформенный адрес — было нечем вовсе.
 */
describe('reorderServices (§9.6)', () => {
  function seedThree() {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db);
    const app = insertService(db, projectId, serverId, { name: 'app', serviceName: 'fd-demo' });
    const api = insertService(db, projectId, serverId, {
      name: 'api',
      serviceName: 'fd-demo-api',
    });
    const bot = insertService(db, projectId, serverId, {
      name: 'bot',
      serviceName: 'fd-demo-bot',
      role: 'worker',
    });
    return { db, projectId, app, api, bot };
  }

  it('переставляет строки и нумерует их с нуля', () => {
    const { db, projectId, app, api, bot } = seedThree();

    const rows = reorderServices(db, projectId, [api.id, bot.id, app.id]);

    expect(rows.map((r) => r.name)).toEqual(['api', 'bot', 'app']);
    expect(rows.map((r) => r.sortOrder)).toEqual([0, 1, 2]);
    // Тот же порядок читает и всё остальное — `serviceResolveOrder`.
    expect(listServices(db, projectId).map((r) => r.name)).toEqual(['api', 'bot', 'app']);
  });

  // От номеров зависит, кто держит платформенный адрес, — неполный список
  // означал бы, что номера неназванных строк выбирает сервер.
  it('отвергает неполный список', () => {
    const { db, projectId, api } = seedThree();
    expect(() => reorderServices(db, projectId, [api.id])).toThrow(/exactly once/);
  });

  it('отвергает дубликат в списке', () => {
    const { db, projectId, app, api } = seedThree();
    expect(() => reorderServices(db, projectId, [app.id, api.id, api.id])).toThrow(/exactly once/);
  });

  it('отвергает чужую строку', () => {
    const { db, projectId, app, api } = seedThree();
    const other = seedProject(db, { serverId: 'srv2', name: 'other' });
    const alien = insertService(db, other.projectId, other.serverId, {
      name: 'app',
      serviceName: 'fd-other',
    });
    expect(() => reorderServices(db, projectId, [app.id, api.id, alien.id])).toThrow(
      /does not belong/,
    );
  });

  it('ничего не пишет, когда список отвергнут', () => {
    const { db, projectId, api } = seedThree();
    expect(() => reorderServices(db, projectId, [api.id])).toThrow();
    expect(listServices(db, projectId).map((r) => r.sortOrder)).toEqual([0, 0, 0]);
  });
});

/**
 * §3.50: «на каком хосте живёт этот юнит» — вопрос к БД, а не к имени в URL.
 * До 2026-09-03 его не задавал никто: `getServiceLogs` запускала `journalctl`
 * локально, и панель показывала журнал СВОЕГО хоста вместо хоста проекта.
 */
describe('locateServiceUnit (§3.50)', () => {
  it('находит хост по строке СЕРВИСА', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { name: 'shop' });
    insertService(db, projectId, serverId, { name: 'api', serviceName: 'fd-shop-api' });

    expect(locateServiceUnit(db, 'fd-shop-api')).toEqual({ kind: 'ok', serverId, projectId });
  });

  // Проект, созданный, но ни разу не задеплоенный, строки сервиса ещё не имеет
  // (её заводит `ensureServiceRow`), — а именно это имя панель кладёт в URL
  // вкладки «Логи» (`project.serviceName`).
  it('находит хост по строке ПРОЕКТА, когда строки сервиса нет', () => {
    const db = makeDb();
    const { projectId, serverId } = seedProject(db, { name: 'demo' });
    expect(locateServiceUnit(db, 'fd-demo')).toEqual({ kind: 'ok', serverId, projectId });
  });

  it('неизвестное имя — not_found, а не «прочитаем где-нибудь»', () => {
    const db = makeDb();
    seedProject(db, { name: 'demo' });
    expect(locateServiceUnit(db, 'fd-someone-else')).toEqual({ kind: 'not_found' });
  });

  // `unique(server_id, service_name)` — уникальность в пределах СЕРВЕРА, а не
  // платформы. Молча выбрать первого попавшегося значило бы вернуться к
  // исходному дефекту другим путём.
  it('одно имя на двух серверах — ambiguous, пока не назван проект', () => {
    const db = makeDb();
    const a = seedProject(db, { name: 'shop' });
    const b = seedProject(db, { serverId: 'srv2', name: 'shop-2' });
    db.update(projects).set({ serviceName: 'fd-shop' }).where(eq(projects.id, a.projectId)).run();
    db.update(projects).set({ serviceName: 'fd-shop' }).where(eq(projects.id, b.projectId)).run();

    const found = locateServiceUnit(db, 'fd-shop');
    expect(found.kind).toBe('ambiguous');

    expect(locateServiceUnit(db, 'fd-shop', b.projectId)).toEqual({
      kind: 'ok',
      serverId: b.serverId,
      projectId: b.projectId,
    });
  });

  it('projectId чужого проекта не даёт добраться до его юнита', () => {
    const db = makeDb();
    const a = seedProject(db, { name: 'shop' });
    const b = seedProject(db, { serverId: 'srv2', name: 'blog' });
    db.update(projects).set({ serviceName: 'fd-shop' }).where(eq(projects.id, a.projectId)).run();

    expect(locateServiceUnit(db, 'fd-shop', b.projectId)).toEqual({ kind: 'not_found' });
  });
});
