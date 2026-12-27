/**
 * Task П6: `/api/projects/:id/database` — GET / POST / DELETE / GET dump.
 *
 * What this file is really about is the perimeter: the permission each verb
 * sits behind, the 409/404 pair, and the re-auth in front of the one call that
 * destroys data no deploy can rebuild. The provisioning itself is covered in
 * `server/src/services/__tests__/database-service.test.ts`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { auditLog, databases, projects, servers, users } from '@fd/db';
import type { DbClient } from '@fd/db';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { hashPasswordSync } from '../../lib/crypto.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const createDatabaseMock = vi.fn();
const dropDatabaseMock = vi.fn();
const openDumpMock = vi.fn();
const checkHealthMock = vi.fn();
const rotateMock = vi.fn();
const planRestoreMock = vi.fn();
const runRestoreMock = vi.fn();
const snapshotsMock = vi.fn();

vi.mock('../../services/database-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/database-service.js')>();
  return {
    ...actual,
    createDatabase: (...args: unknown[]) => createDatabaseMock(...args),
    dropDatabase: (...args: unknown[]) => dropDatabaseMock(...args),
    openDatabaseDump: (...args: unknown[]) => openDumpMock(...args),
    checkDatabaseHealth: (...args: unknown[]) => checkHealthMock(...args),
    rotateDatabasePassword: (...args: unknown[]) => rotateMock(...args),
  };
});

vi.mock('../../services/database-restore.js', () => ({
  planPgRestore: (...args: unknown[]) => planRestoreMock(...args),
  runPgRestore: (...args: unknown[]) => runRestoreMock(...args),
}));

vi.mock('../../services/backup-restore.js', () => ({
  listServerSnapshots: (...args: unknown[]) => snapshotsMock(...args),
}));

const { createDatabasesRouter } = await import('../databases.js');
const { DatabaseServiceError } = await import('../../services/database-service.js');

const PASSWORD = 'correct-horse-battery';
const USER_ID = 'u1';

function makeDb(): { db: DbClient; projectId: string } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 'srv1', name: 'panel', host: '127.0.0.1', isLocal: true }).run();
  db.insert(users)
    .values({
      id: USER_ID,
      username: 'owner',
      passwordHash: hashPasswordSync(PASSWORD),
      role: 'owner',
    })
    .run();
  const project = db
    .insert(projects)
    .values({
      name: 'shop',
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/shop',
      kind: 'node',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
    })
    .returning({ id: projects.id })
    .get();
  return { db, projectId: project.id };
}

function seedRow(db: DbClient, projectId: string): void {
  db.insert(databases)
    .values({
      id: 'db1',
      projectId,
      serverId: 'srv1',
      slug: 'shop',
      engine: 'postgres',
      dbName: 'fdb_shop',
      dbUser: 'fdb_shop',
      passwordEnc: 'ignored-by-these-tests',
      status: 'ready',
    })
    .run();
}

function makeApp(db: DbClient, role: 'owner' | 'operator' = 'owner') {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ id: USER_ID, username: 'owner', role }));
  app.route('/api/projects', createDatabasesRouter());
  return app;
}

const events = (db: DbClient): string[] =>
  db
    .select()
    .from(auditLog)
    .all()
    .map((r) => r.event);

beforeEach(() => {
  createDatabaseMock.mockReset();
  dropDatabaseMock.mockReset();
  openDumpMock.mockReset();
  checkHealthMock.mockReset();
  rotateMock.mockReset();
  planRestoreMock.mockReset();
  runRestoreMock.mockReset();
  snapshotsMock.mockReset();
});

describe('GET /api/projects/:id/database', () => {
  it('returns null for a project with no database', async () => {
    const { db, projectId } = makeDb();
    const res = await makeApp(db).request(`/api/projects/${projectId}/database`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ database: null, health: null });
  });

  it('returns the row without the password, and no health unless asked', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);

    const res = await makeApp(db).request(`/api/projects/${projectId}/database`);
    const body = await res.json();

    expect(body.data.database).toMatchObject({ dbName: 'fdb_shop', status: 'ready' });
    // The credential is not part of the DTO at all — not masked, absent.
    expect(JSON.stringify(body)).not.toContain('passwordEnc');
    // A live check opens an SSH session; the page must not pay for it on
    // every render.
    expect(checkHealthMock).not.toHaveBeenCalled();
    expect(body.data.health).toBeNull();
  });

  it('asks the host only with ?health=1, and survives a host that is down', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    checkHealthMock.mockRejectedValueOnce(new Error('ssh down'));

    const res = await makeApp(db).request(`/api/projects/${projectId}/database?health=1`);

    expect(checkHealthMock).toHaveBeenCalledOnce();
    // A server that is unreachable is a reason to show the row as unreachable,
    // not to 500 the page that would have told the owner about it.
    expect(res.status).toBe(200);
    // `listenAddresses: null` — «не спрашивали», а не «localhost» (§3.19).
    expect((await res.json()).data.health).toEqual({
      ready: false,
      exists: false,
      listenAddresses: null,
    });
  });

  it('404s for an unknown project', async () => {
    const { db } = makeDb();
    const res = await makeApp(db).request('/api/projects/nope/database');
    expect(res.status).toBe(404);
  });

  it('lets an operator READ it — the gate is `view`, which an operator has', async () => {
    // Control case for the two below: `view` is what an operator DOES have.
    const { db, projectId } = makeDb();
    const res = await makeApp(db, 'operator').request(`/api/projects/${projectId}/database`);
    expect(res.status).toBe(200);
  });
});

describe('POST /api/projects/:id/database', () => {
  it('creates, returns 201 with the warning, and records database.created', async () => {
    const { db, projectId } = makeDb();
    createDatabaseMock.mockResolvedValueOnce({
      database: {
        id: 'db1',
        projectId,
        serverId: 'srv1',
        slug: 'shop',
        engine: 'postgres',
        dbName: 'fdb_shop',
        dbUser: 'fdb_shop',
        status: 'ready',
        createdAt: 'now',
        updatedAt: 'now',
      },
      envKey: 'DATABASE_URL',
      warning: 'Переменная DATABASE_URL добавлена…',
    });

    const res = await makeApp(db).request(`/api/projects/${projectId}/database`, {
      method: 'POST',
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.envKey).toBe('DATABASE_URL');
    expect(events(db)).toEqual(['database.created']);
    // The journal is readable by every owner for 90 days and rides into every
    // backup — identifiers only, never the credential.
    const details = JSON.parse(db.select().from(auditLog).all()[0]!.details ?? '{}');
    expect(details).toEqual({ projectId, engine: 'postgres', dbName: 'fdb_shop' });
  });

  it('409s when the project already has one', async () => {
    const { db, projectId } = makeDb();
    createDatabaseMock.mockRejectedValueOnce(
      new DatabaseServiceError('ALREADY_EXISTS', 'У проекта уже есть база данных', 409),
    );
    const res = await makeApp(db).request(`/api/projects/${projectId}/database`, {
      method: 'POST',
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('ALREADY_EXISTS');
    expect(events(db)).toEqual([]);
  });

  /**
   * §3.32(а). Отказ `--ensure` на закалённом хосте владелец обходит сам — тем
   * же хелпером по SSH. Команда едет в `details` (слот конверта ошибки уже
   * объявлен в `packages/shared/src/types/api.ts`), потому что карточка делает
   * из неё кнопку «скопировать»; текст в теле — абзац, который надо выделять.
   */
  it('прокидывает команду ручного обхода в details ответа', async () => {
    const { db, projectId } = makeDb();
    createDatabaseMock.mockRejectedValueOnce(
      new DatabaseServiceError(
        'ENSURE_NO_TRANSIENT_UNIT',
        'панель не может ставить пакеты со своего хоста…',
        502,
        'sudo /usr/local/lib/frostdeploy/fd-db --ensure',
      ),
    );

    const res = await makeApp(db).request(`/api/projects/${projectId}/database`, {
      method: 'POST',
    });

    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error.code).toBe('ENSURE_NO_TRANSIENT_UNIT');
    expect(body.error.details).toEqual({
      command: 'sudo /usr/local/lib/frostdeploy/fd-db --ensure',
    });
    // Ничего не создано — журналу писать нечего.
    expect(events(db)).toEqual([]);
  });

  it('обычный отказ едет без details — их незачем выдумывать', async () => {
    const { db, projectId } = makeDb();
    createDatabaseMock.mockRejectedValueOnce(
      new DatabaseServiceError('HELPER_FAILED', 'fd-db --create упал', 502),
    );
    const res = await makeApp(db).request(`/api/projects/${projectId}/database`, {
      method: 'POST',
    });
    expect((await res.json()).error.details).toBeUndefined();
  });

  it('403s an operator: creating provisions a role on a client host', async () => {
    const { db, projectId } = makeDb();
    const res = await makeApp(db, 'operator').request(`/api/projects/${projectId}/database`, {
      method: 'POST',
    });
    expect(res.status).toBe(403);
    expect(createDatabaseMock).not.toHaveBeenCalled();
  });
});

describe('DELETE /api/projects/:id/database', () => {
  const del = (app: ReturnType<typeof makeApp>, projectId: string, body: unknown) =>
    app.request(`/api/projects/${projectId}/database`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('drops with the right password and records database.deleted', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    dropDatabaseMock.mockResolvedValueOnce({
      dropped: true,
      envKept: false,
      envKeptReason: null,
    });

    const res = await del(makeApp(db), projectId, { password: PASSWORD });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ deleted: true, envKept: false, warning: null });
    expect(dropDatabaseMock).toHaveBeenCalledOnce();
    expect(events(db)).toEqual(['database.deleted']);
  });

  /**
   * Review M8: the owner repointed DATABASE_URL at an external database after
   * this one was created. Deleting ours leaves that string alone — and says
   * so, because silence here reads as "the variable is gone".
   */
  it('says out loud when a foreign DATABASE_URL was left in place', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    dropDatabaseMock.mockResolvedValueOnce({
      dropped: true,
      envKept: true,
      envKeptReason: 'foreign',
    });

    const res = await del(makeApp(db), projectId, { password: PASSWORD });

    const body = await res.json();
    expect(body.data.envKept).toBe(true);
    expect(String(body.data.warning)).toMatch(/DATABASE_URL оставлена/);
    const details = JSON.parse(db.select().from(auditLog).all()[0]!.details ?? '{}');
    expect(details.envKept).toBe(true);
    expect(details.envKeptReason).toBe('foreign');
  });

  /**
   * Re-review of М8. An undecryptable variable is a DIFFERENT sentence from a
   * repointed one: the first is a state the owner needs to investigate (a
   * half-finished key rotation), the second is a decision they already made.
   * The important part is what both share — 200, and `database.deleted` in the
   * journal, because the database really is gone.
   */
  it('reports an undecryptable DATABASE_URL as a success with its own remark', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    dropDatabaseMock.mockResolvedValueOnce({
      dropped: true,
      envKept: true,
      envKeptReason: 'unreadable',
    });

    const res = await del(makeApp(db), projectId, { password: PASSWORD });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.envKeptReason).toBe('unreadable');
    expect(String(body.data.warning)).toMatch(/не удалось расшифровать/);
    // The drop happened; the journal must say so.
    expect(events(db)).toEqual(['database.deleted']);
  });

  it('401s on a wrong password and drops NOTHING', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);

    const res = await del(makeApp(db), projectId, { password: 'wrong' });

    expect(res.status).toBe(401);
    expect(dropDatabaseMock).not.toHaveBeenCalled();
    expect(events(db)).toEqual([]);
  });

  it('404s when the project has no database — before asking for a password', async () => {
    const { db, projectId } = makeDb();
    const res = await del(makeApp(db), projectId, { password: PASSWORD });
    expect(res.status).toBe(404);
    expect(dropDatabaseMock).not.toHaveBeenCalled();
  });

  it('400s without a password at all (the re-auth is not optional)', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await del(makeApp(db), projectId, {});
    expect(res.status).toBe(400);
    expect(dropDatabaseMock).not.toHaveBeenCalled();
  });

  it('403s an operator before the password is even considered', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await del(makeApp(db, 'operator'), projectId, { password: PASSWORD });
    expect(res.status).toBe(403);
    expect(dropDatabaseMock).not.toHaveBeenCalled();
  });
});

/**
 * §3.17. Ротация меняет креды под работающим сайтом, поэтому перед ней стоит
 * тот же re-auth, что перед удалением базы (пароль ВЫЗЫВАЮЩЕГО, не владельца —
 * задача П4), и она обязана оставить след в журнале: до следующего деплоя
 * процесс продолжает жить на старом соединении, и «почему проект вдруг не
 * подключается» отвечает только `audit_log`.
 */
describe('POST /api/projects/:id/database/password', () => {
  const rotate = (app: ReturnType<typeof makeApp>, projectId: string, body: unknown) =>
    app.request(`/api/projects/${projectId}/database/password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('ротирует с верным паролем и пишет database.password_rotated', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    rotateMock.mockResolvedValueOnce({ envKept: false, envKeptReason: null });

    const res = await rotate(makeApp(db), projectId, { password: PASSWORD });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toMatchObject({ rotated: true, envKept: false });
    // Успех — не «всё применилось»: до деплоя процесс держит старую строку.
    expect(String(body.data.warning)).toMatch(/следующим деплоем/);
    expect(events(db)).toEqual(['database.password_rotated']);
    const details = JSON.parse(db.select().from(auditLog).all()[0]!.details ?? '{}');
    expect(details).toEqual({
      projectId,
      engine: 'postgres',
      dbName: 'fdb_shop',
      envKept: false,
    });
    // Ни старого пароля, ни нового — нигде.
    expect(JSON.stringify(body)).not.toContain(PASSWORD);
  });

  it('говорит вслух, что ЧУЖОЙ DATABASE_URL остался прежним', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    rotateMock.mockResolvedValueOnce({ envKept: true, envKeptReason: 'foreign' });

    const body = await (await rotate(makeApp(db), projectId, { password: PASSWORD })).json();

    expect(body.data.envKeptReason).toBe('foreign');
    expect(String(body.data.warning)).toMatch(/указывает не на эту базу/);
  });

  it('401 на неверном пароле — и ничего не ротирует', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await rotate(makeApp(db), projectId, { password: 'wrong' });
    expect(res.status).toBe(401);
    expect(rotateMock).not.toHaveBeenCalled();
    expect(events(db)).toEqual([]);
  });

  it('400 без пароля — re-auth не опционален', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    expect((await rotate(makeApp(db), projectId, {})).status).toBe(400);
    expect(rotateMock).not.toHaveBeenCalled();
  });

  it('404, когда базы нет — до вопроса про пароль', async () => {
    const { db, projectId } = makeDb();
    const res = await rotate(makeApp(db), projectId, { password: PASSWORD });
    expect(res.status).toBe(404);
    expect(rotateMock).not.toHaveBeenCalled();
  });

  it('403 оператору — ротация это manage_projects', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await rotate(makeApp(db, 'operator'), projectId, { password: PASSWORD });
    expect(res.status).toBe(403);
    expect(rotateMock).not.toHaveBeenCalled();
  });

  it('отказ сервиса едет своим статусом, а в журнал не попадает', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    rotateMock.mockRejectedValueOnce(
      new DatabaseServiceError('HELPER_FAILED', 'fd-db --set-password упал', 502),
    );
    const res = await rotate(makeApp(db), projectId, { password: PASSWORD });
    expect(res.status).toBe(502);
    expect(events(db)).toEqual([]);
  });
});

/**
 * §3.18. Ночной снимок ВСЕГДА содержал `pg/<slug>.dump`, а обратного пути из
 * панели не было — восстановление жило ручной процедурой в runbook 07.
 *
 * Периметр здесь про три вещи: ручки скоупятся ПРОЕКТОМ (карточка базы живёт
 * на его странице, требовать `manage_servers` ради своей же базы незачем),
 * dry-run читающий и пароля не спрашивает, а сам restore спрашивает — потому
 * что `pg_restore --clean` уничтожает текущее содержимое.
 */
describe('восстановление базы из снимка (§3.18)', () => {
  const dryRun = (app: ReturnType<typeof makeApp>, projectId: string, body: unknown) =>
    app.request(`/api/projects/${projectId}/database/restore/dry-run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const restore = (app: ReturnType<typeof makeApp>, projectId: string, body: unknown) =>
    app.request(`/api/projects/${projectId}/database/restore`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('список снимков берётся у СЕРВЕРА БАЗЫ и доступен по праву view', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    snapshotsMock.mockResolvedValueOnce([{ id: 'abc', time: 'now' }]);

    const res = await makeApp(db, 'operator').request(
      `/api/projects/${projectId}/database/snapshots`,
    );

    expect(res.status).toBe(200);
    // Сервер берётся из строки базы, а не из проекта: строка помнит, ГДЕ база
    // реально создана (ревью I6).
    expect(snapshotsMock).toHaveBeenCalledWith(expect.anything(), 'srv1');
  });

  it('404 на список снимков, когда у проекта нет базы', async () => {
    const { db, projectId } = makeDb();
    const res = await makeApp(db).request(`/api/projects/${projectId}/database/snapshots`);
    expect(res.status).toBe(404);
    expect(snapshotsMock).not.toHaveBeenCalled();
  });

  it('dry-run отвечает планом и НЕ спрашивает пароль', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    planRestoreMock.mockResolvedValueOnce({
      snapshotId: 'abc123',
      slug: 'shop',
      dbName: 'fdb_shop',
      found: true,
      bytes: 4096,
    });

    const res = await dryRun(makeApp(db), projectId, { snapshotId: 'latest' });

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ found: true, bytes: 4096 });
    // Читающая ручка ничего не меняет — журналу писать нечего.
    expect(events(db)).toEqual([]);
  });

  it('отсутствие дампа в снимке — это ЧЕСТНЫЙ отказ до всякого --clean', async () => {
    // Снимок старше базы. Узнать это после `--clean` значило бы получить
    // пустую базу и нечем её наполнить.
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    runRestoreMock.mockRejectedValueOnce(
      new DatabaseServiceError('DUMP_NOT_IN_SNAPSHOT', 'В снимке нет дампа базы', 409),
    );

    const res = await restore(makeApp(db), projectId, {
      snapshotId: 'abc123',
      password: PASSWORD,
    });

    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe('DUMP_NOT_IN_SNAPSHOT');
    expect(events(db)).toEqual([]);
  });

  it('восстанавливает и пишет database.restored с id снимка', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    runRestoreMock.mockResolvedValueOnce({
      ok: true,
      snapshotId: 'abc123',
      dbName: 'fdb_shop',
      bytes: 4096,
      ignoredErrors: 0,
    });

    const res = await restore(makeApp(db), projectId, {
      snapshotId: 'abc123',
      password: PASSWORD,
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    // Успех — не «всё хорошо»: приложение держит соединения к базе, содержимое
    // которой только что заменили.
    expect(String(body.data.warning)).toMatch(/[Пп]ерезапустите сайт/);
    expect(events(db)).toEqual(['database.restored']);
    const details = JSON.parse(db.select().from(auditLog).all()[0]!.details ?? '{}');
    expect(details).toEqual({
      projectId,
      dbName: 'fdb_shop',
      snapshotId: 'abc123',
      bytes: 4096,
      ignoredErrors: 0,
    });
    expect(JSON.stringify(body)).not.toContain(PASSWORD);
  });

  it('пропущенные операторы называются числом, а не прячутся за «Восстановлено»', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    runRestoreMock.mockResolvedValueOnce({
      ok: true,
      snapshotId: 'abc123',
      dbName: 'fdb_shop',
      bytes: 4096,
      ignoredErrors: 7,
    });

    const body = await (
      await restore(makeApp(db), projectId, { snapshotId: 'abc123', password: PASSWORD })
    ).json();

    expect(String(body.data.warning)).toContain('7');
    const details = JSON.parse(db.select().from(auditLog).all()[0]!.details ?? '{}');
    expect(details.ignoredErrors).toBe(7);
  });

  it('401 на неверном пароле — и ничего не восстанавливает', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await restore(makeApp(db), projectId, {
      snapshotId: 'abc123',
      password: 'wrong',
    });
    expect(res.status).toBe(401);
    expect(runRestoreMock).not.toHaveBeenCalled();
    expect(events(db)).toEqual([]);
  });

  it('400 на снимке, который restic принял бы за ФЛАГ', async () => {
    // `--target` в позиции id снимка — это argv-контрабанда, и её отбивает
    // схема, а не сервис (то же правило, что у гранулярного восстановления).
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await restore(makeApp(db), projectId, {
      snapshotId: '--target',
      password: PASSWORD,
    });
    expect(res.status).toBe(400);
    expect(runRestoreMock).not.toHaveBeenCalled();
  });

  it('403 оператору на обе пишущие ручки', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    expect((await dryRun(makeApp(db, 'operator'), projectId, { snapshotId: 'x' })).status).toBe(
      403,
    );
    expect(
      (await restore(makeApp(db, 'operator'), projectId, { snapshotId: 'x', password: PASSWORD }))
        .status,
    ).toBe(403);
    expect(planRestoreMock).not.toHaveBeenCalled();
    expect(runRestoreMock).not.toHaveBeenCalled();
  });
});

describe('GET /api/projects/:id/database/dump', () => {
  it('streams the archive with a download filename and records the event', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const raw = Buffer.from([0x50, 0x47, 0x44, 0x4d, 0x50, 0xff, 0x00]);
    openDumpMock.mockResolvedValueOnce({
      filename: 'fdb_shop-2026-08-24.dump',
      stream: Readable.from([raw.subarray(0, 3), raw.subarray(3)]),
    });

    const res = await makeApp(db).request(`/api/projects/${projectId}/database/dump`);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toContain('fdb_shop-2026-08-24.dump');
    // Byte-exact через несколько чанков: UTF-8-раундтрип где угодно на этом
    // пути заменил бы 0xff на U+FFFD и отдал бы архив, который pg_restore
    // открывает и не может дочитать.
    expect(Buffer.from(await res.arrayBuffer()).equals(raw)).toBe(true);
    expect(events(db)).toEqual(['database.dump_downloaded']);
    // §3.20: размера в журнале больше нет — он был доступен ровно потому, что
    // весь архив лежал в памяти панели.
    const details = JSON.parse(db.select().from(auditLog).all()[0]!.details ?? '{}');
    expect(details).toEqual({ projectId, streamed: true });
  });

  it('403s an operator: the dump is a copy of client data leaving the fleet', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    const res = await makeApp(db, 'operator').request(`/api/projects/${projectId}/database/dump`);
    expect(res.status).toBe(403);
    expect(openDumpMock).not.toHaveBeenCalled();
  });

  it('maps a helper failure to its status instead of a bare 500', async () => {
    const { db, projectId } = makeDb();
    seedRow(db, projectId);
    // §3.20: отказ хелпера решается ДО первых байт, поэтому он остаётся
    // обычным 502 с читаемым текстом, а не оборванным «успешным» файлом.
    openDumpMock.mockRejectedValueOnce(
      new DatabaseServiceError('HELPER_FAILED', 'fd-db --dump упал', 502),
    );
    const res = await makeApp(db).request(`/api/projects/${projectId}/database/dump`);
    expect(res.status).toBe(502);
    expect(events(db)).toEqual([]);
  });
});
