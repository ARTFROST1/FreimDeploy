/**
 * Task П6 («БД как сервис»), panel side.
 *
 * The helper is proven by `scripts/__tests__/db-helper.test.ts` against a real
 * shell; what is left for this file is the ORDER of what the panel does and
 * what it does when a step fails — the two things that decide whether a failed
 * creation leaves a database nobody can see or an env var pointing at nothing.
 *
 * The executor is a stub that records every call, so "ensure before create",
 * "password on stdin, never in argv" and "the row is rolled back" are
 * assertions rather than hopes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { and, eq } from 'drizzle-orm';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import * as schema from '@fd/db';
import { databases, envVariables, projects, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { ExecOpts, ExecResult, Executor } from '../../lib/executor/types.js';
import { decrypt, encrypt } from '../../lib/crypto.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';
process.env.FD_DB_HELPER = '/usr/local/lib/frostdeploy/fd-db';

interface RecordedCall {
  cmd: string;
  args: string[];
  stdin?: string;
  shell?: string;
}

let calls: RecordedCall[] = [];
/** Per-verb behaviour: `undefined` = success. */
let failVerb: string | null = null;
let dumpBase64 = '';
/** §3.20: чанки, которыми стрим-транспорт отдаёт архив. */
let dumpChunks: Buffer[] = [];
/** §3.19: что `--ensure`/`--status` отвечают про `listen_addresses` кластера. */
let listenAddresses: string | null = null;
/** §3.32а: JSON, который упавший `--ensure` печатает на stdout (код + команда). */
let ensureFailureJson = '';

const executor: Executor = {
  target: 'stub',
  async exec(cmd: string, args: string[], opts: ExecOpts = {}): Promise<ExecResult> {
    calls.push({ cmd, args, stdin: opts.stdin });
    const verb = args[1];
    if (failVerb && verb === failVerb) {
      // Настоящий хелпер печатает JSON-объект отказа на stdout и человеческий
      // текст на stderr (кроме --dump, у которого stdout занят архивом).
      return { stdout: ensureFailureJson, stderr: `fd-db: ${verb} exploded`, exitCode: 1 };
    }
    const listen = listenAddresses === null ? '' : `,"listen_addresses":"${listenAddresses}"`;
    if (verb === '--status') {
      return {
        stdout: `{"ok":true,"engine":"postgres","name":"fdb_shop","ready":true,"exists":true${listen}}\n`,
        stderr: '',
        exitCode: 0,
      };
    }
    if (verb === '--ensure') {
      return {
        stdout: `{"ok":true,"engine":"postgres","installed":false,"version":"15.19"${listen}}\n`,
        stderr: '',
        exitCode: 0,
      };
    }
    return { stdout: '{"ok":true}\n', stderr: '', exitCode: 0 };
  },
  async execShell(script: string, _opts: ExecOpts = {}): Promise<ExecResult> {
    calls.push({ cmd: 'sh', args: [], shell: script });
    if (failVerb === '--dump') return { stdout: '', stderr: 'boom', exitCode: 2 };
    return { stdout: dumpBase64, stderr: '', exitCode: 0 };
  },
  /**
   * §3.20. Отдаёт СЫРЫЕ байты чанками и код возврата отдельно — ровно то, что
   * делают оба настоящих транспорта (`bash` локально, клиент `ssh` удалённо:
   * с точки зрения Node это в обоих случаях локальный дочерний процесс).
   */
  execStream(cmd: string, args: string[], opts: ExecOpts = {}) {
    calls.push({ cmd, args, stdin: opts.stdin });
    const stdout = new PassThrough();
    const exitCode = failVerb === '--dump' ? 2 : 0;
    const stderr = exitCode === 0 ? '' : 'fd-db: pg_dump of fdb_shop failed';
    // Байты уходят в поток и ТОЛЬКО потом закрывается процесс — иначе тест
    // проверял бы не тот порядок, что бывает на живом хосте.
    const done = new Promise<{ exitCode: number; stderr: string }>((resolve) => {
      setImmediate(() => {
        for (const chunk of dumpChunks) stdout.write(chunk);
        stdout.end();
        setImmediate(() => resolve({ exitCode, stderr }));
      });
    });
    return { stdout, done, cancel: () => stdout.destroy() };
  },
  async writeFile() {},
  async readFile() {
    return '';
  },
  async fileExists() {
    return false;
  },
};

vi.mock('../../lib/executor/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/executor/index.js')>();
  return { ...actual, getExecutor: async () => executor };
});

const {
  createDatabase,
  dropDatabase,
  dumpDatabase,
  checkDatabaseHealth,
  openDatabaseDump,
  rotateDatabasePassword,
  getDatabase,
  serverPgDatabaseSlugs,
  generateDbPassword,
  buildDatabaseUrl,
  DatabaseServiceError,
  DATABASE_URL_KEY,
  ENV_APPLIES_NEXT_DEPLOY,
} = await import('../database-service.js');
const { repoPasswordSettingKey } = await import('../backup-provision.js');
const { setEncryptedSetting } = await import('../settings-service.js');
const projectService = await import('../project-service.js');
const { getProjectEnvVars, getDecryptedEnvVar, upsertProjectEnvVar } = projectService;

const resolveKey = async (): Promise<string> => 'unused';

function makeDb(projectName = 'shop'): { db: DbClient; projectId: string } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 'srv1', name: 'panel', host: '127.0.0.1', isLocal: true }).run();
  const project = db
    .insert(projects)
    .values({
      name: projectName,
      serverId: 'srv1',
      repoUrl: 'https://github.com/acme/shop',
      kind: 'node',
      baseDir: `/srv/frostdeploy/${projectName}`,
      serviceName: `fd-${projectName}`,
    })
    .returning({ id: projects.id })
    .get();
  return { db, projectId: project.id };
}

const helperCalls = (): RecordedCall[] => calls.filter((c) => c.cmd === 'sudo');
const verbs = (): string[] => helperCalls().map((c) => c.args[1] ?? '');

beforeEach(() => {
  calls = [];
  failVerb = null;
  listenAddresses = null;
  ensureFailureJson = '';
  dumpBase64 = Buffer.from('PGDMP-fake').toString('base64');
  dumpChunks = [Buffer.from('PGDMP-fake')];
});

/**
 * §3.32(а). Два отказа `--ensure` — про то, чего панель структурно не может:
 * apt не пишет внутри mount-namespace её собственного юнита. Хелпер отвечает
 * кодом и КОМАНДОЙ; панель обязана донести их до карточки, а не перемолоть в
 * «fd-db --ensure завершился с кодом 1».
 */
describe('действенный отказ --ensure (§3.32а)', () => {
  const refuse = (code: string, command: string, message: string): void => {
    failVerb = '--ensure';
    ensureFailureJson = JSON.stringify({ ok: false, error: message, code, command });
  };

  it('сохраняет код хелпера и команду вместо обёртки HELPER_FAILED', async () => {
    const { db, projectId } = makeDb();
    refuse(
      'ENSURE_NO_TRANSIENT_UNIT',
      'sudo /usr/local/lib/frostdeploy/fd-db --ensure',
      'панель не может ставить пакеты со своего хоста…',
    );

    const err = await createDatabase(db, projectId, resolveKey).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(DatabaseServiceError);
    const failure = err as InstanceType<typeof DatabaseServiceError>;
    expect(failure.code).toBe('ENSURE_NO_TRANSIENT_UNIT');
    expect(failure.command).toBe('sudo /usr/local/lib/frostdeploy/fd-db --ensure');
    // Текст — хелпера, не наш: он единственный знает, ЧТО именно не вышло.
    expect(failure.message).toContain('не может ставить пакеты');
    // И строка откачена: повтор после ручного --ensure должен быть чистым
    // повтором, а не 409 против строки, которая ничем не стала.
    expect(getDatabase(db, projectId)).toBeNull();
  });

  it('второй отказ несёт СВОЙ код — это разные состояния хоста', async () => {
    const { db, projectId } = makeDb();
    refuse(
      'ENSURE_APT_READ_ONLY',
      'sudo /usr/local/lib/frostdeploy/fd-db --ensure',
      'apt уткнулся…',
    );
    const err = (await createDatabase(db, projectId, resolveKey).catch(
      (e: unknown) => e,
    )) as InstanceType<typeof DatabaseServiceError>;
    expect(err.code).toBe('ENSURE_APT_READ_ONLY');
  });

  it('обычный отказ хелпера остаётся HELPER_FAILED и без команды', async () => {
    const { db, projectId } = makeDb();
    failVerb = '--create';
    const err = (await createDatabase(db, projectId, resolveKey).catch(
      (e: unknown) => e,
    )) as InstanceType<typeof DatabaseServiceError>;
    expect(err.code).toBe('HELPER_FAILED');
    expect(err.command).toBeUndefined();
  });
});

/**
 * §3.19. `DATABASE_URL` панель всегда собирает на `127.0.0.1`, и на свежем
 * Debian это правда. На сервере, где PostgreSQL стоял ДО Freim Deploy, конфиг
 * чужой — и владелец узнал бы, что управляемая база слушает весь мир, только
 * из чужого сканера. Хелпер отвечает значением, панель выносит вердикт и
 * ГОВОРИТ; чужой postgresql.conf не трогает никто.
 */
describe('listen_addresses (§3.19)', () => {
  it('предупреждает при создании, когда кластер слушает не только localhost', async () => {
    const { db, projectId } = makeDb();
    listenAddresses = '*';

    const result = await createDatabase(db, projectId, resolveKey);

    // База создана — это предупреждение, а не отказ: кластер был таким и до
    // нас, а отказ оставил бы владельца без базы и без объяснения.
    expect(result.database.status).toBe('ready');
    expect(result.warning).toContain(ENV_APPLIES_NEXT_DEPLOY);
    expect(result.warning).toContain('listen_addresses');
    expect(result.warning).toContain('*');
  });

  it('молчит про честный localhost и про сервер, который не ответил', async () => {
    for (const value of ['localhost', null]) {
      const { db, projectId } = makeDb();
      listenAddresses = value;
      const result = await createDatabase(db, projectId, resolveKey);
      expect(result.warning).toBe(ENV_APPLIES_NEXT_DEPLOY);
    }
  });

  it('НИ ОДИН вызов хелпера не пытается поправить чужой конфиг', async () => {
    const { db, projectId } = makeDb();
    listenAddresses = '0.0.0.0';
    await createDatabase(db, projectId, resolveKey);
    // Глаголов у хелпера ровно столько, сколько было: правки конфига среди
    // них нет и появиться не должно.
    expect(verbs()).toEqual(['--ensure', '--create']);
  });

  it('«Проверить на сервере» отдаёт живое значение, а не запомненное при создании', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    listenAddresses = '0.0.0.0,::1';

    const health = await checkDatabaseHealth(db, projectId, resolveKey);

    expect(health).toMatchObject({ ready: true, exists: true, listenAddresses: '0.0.0.0,::1' });
  });

  it('старый хелпер без этого поля — это «не знаем», а не «localhost»', async () => {
    // Панель может быть новее хелпера на чужом сервере (обновляются они
    // порознь). Выдуманный безопасный ответ был бы хуже отсутствия ответа.
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    listenAddresses = null;
    expect((await checkDatabaseHealth(db, projectId, resolveKey)).listenAddresses).toBeNull();
  });
});

describe('generateDbPassword / buildDatabaseUrl', () => {
  it('is 48 hex characters — safe in a psql meta-command AND in a URL', () => {
    const pw = generateDbPassword();
    expect(pw).toMatch(/^[0-9a-f]{48}$/);
    // No '@', '/', ':', '?' or '#' means the URL below needs no escaping rule
    // that somebody could get wrong later.
    expect(buildDatabaseUrl('fdb_shop', pw, 'fdb_shop')).toBe(
      `postgres://fdb_shop:${pw}@127.0.0.1:5432/fdb_shop`,
    );
  });

  it('points at loopback, never at the server address', () => {
    expect(buildDatabaseUrl('u', 'p'.repeat(48), 'd')).toContain('@127.0.0.1:5432/');
  });
});

describe('createDatabase', () => {
  it('runs --ensure then --create, with the password on stdin and never in argv', async () => {
    const { db, projectId } = makeDb();

    const result = await createDatabase(db, projectId, resolveKey);

    expect(verbs()).toEqual(['--ensure', '--create']);
    const create = helperCalls()[1]!;
    expect(create.args).toEqual(['/usr/local/lib/frostdeploy/fd-db', '--create', 'shop']);
    const password = (create.stdin ?? '').trim();
    expect(password).toMatch(/^[0-9a-f]{48}$/);
    // `ps` shows argv to every user on the host, and sudo copies it into the
    // journal — the credential must not be there.
    for (const call of helperCalls()) expect(call.args.join(' ')).not.toContain(password);

    expect(result.database).toMatchObject({
      engine: 'postgres',
      dbName: 'fdb_shop',
      dbUser: 'fdb_shop',
      status: 'ready',
    });
  });

  it('turns a dash in the project name into an underscore in the Postgres names', async () => {
    const { db, projectId } = makeDb('les-mubles');
    const result = await createDatabase(db, projectId, resolveKey);
    expect(result.database.dbName).toBe('fdb_les_mubles');
    // …but the SLUG the helper receives is the project name, unchanged: the
    // helper derives the names itself, and two derivations that disagree would
    // create one database and drop another.
    expect(helperCalls()[1]!.args[2]).toBe('les-mubles');
  });

  it('injects DATABASE_URL as a project-wide secret var with the real credentials', async () => {
    const { db, projectId } = makeDb();
    const result = await createDatabase(db, projectId, resolveKey);

    const vars = getProjectEnvVars(db, projectId);
    const row = vars.find((v) => v.key === DATABASE_URL_KEY);
    expect(row).toBeDefined();
    // Secret: the bulk read masks it, exactly like every other credential.
    expect(row!.isSecret).toBe(true);
    expect(row!.value).toBe('••••••••');
    expect(row!.serviceId).toBeNull();

    const revealed = getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY);
    expect(revealed).toMatch(/^postgres:\/\/fdb_shop:[0-9a-f]{48}@127\.0\.0\.1:5432\/fdb_shop$/);
    expect(result.warning).toMatch(/следующим деплоем/);
  });

  it('leaves the project’s other env vars alone', async () => {
    const { db, projectId } = makeDb();
    db.insert(envVariables)
      .values({
        projectId,
        key: 'PORT',
        encryptedValue: encrypt('4300', process.env.ENCRYPTION_KEY as string),
        isSecret: false,
      })
      .run();
    // A pre-existing plaintext row would be re-encrypted by a naive rewrite;
    // upsertProjectEnvVar goes through the editor's own mask contract instead.
    const before = getProjectEnvVars(db, projectId).find((v) => v.key === 'PORT');

    await createDatabase(db, projectId, resolveKey);

    const after = getProjectEnvVars(db, projectId);
    expect(after.map((v) => v.key).sort()).toEqual(['DATABASE_URL', 'PORT']);
    expect(after.find((v) => v.key === 'PORT')!.isSecret).toBe(before!.isSecret);
    // Plaintext value survived the full replace unchanged — the mask contract
    // only applies to secrets, and a non-secret must not become one.
    expect(after.find((v) => v.key === 'PORT')!.value).toBe('4300');
  });

  it('moves the env-stale marker, so the next same-SHA deploy still rebuilds', async () => {
    const { db, projectId } = makeDb();
    const before = db.select().from(projects).where(eq(projects.id, projectId)).get()!.envUpdatedAt;
    await createDatabase(db, projectId, resolveKey);
    const after = db.select().from(projects).where(eq(projects.id, projectId)).get()!.envUpdatedAt;
    expect(after).not.toBe(before);
    expect(after).toBeTruthy();
  });

  it('rolls the row back when the helper refuses, so a retry is a clean retry', async () => {
    const { db, projectId } = makeDb();
    failVerb = '--create';

    await expect(createDatabase(db, projectId, resolveKey)).rejects.toBeInstanceOf(
      DatabaseServiceError,
    );

    // No half-row left behind, and — just as important — no DATABASE_URL
    // pointing at a database that does not exist: that would take the site
    // down on its next deploy instead of just failing the button.
    expect(db.select().from(databases).all()).toEqual([]);
    expect(getProjectEnvVars(db, projectId)).toEqual([]);
  });

  it('rolls back a failure in --ensure too (nothing was created yet)', async () => {
    const { db, projectId } = makeDb();
    failVerb = '--ensure';
    await expect(createDatabase(db, projectId, resolveKey)).rejects.toThrow(/fd-db --ensure/);
    expect(db.select().from(databases).all()).toEqual([]);
    expect(verbs()).toEqual(['--ensure']);
  });

  it('refuses a second database for the same project (409, one per project)', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    await expect(createDatabase(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
      status: 409,
    });
  });

  /**
   * Review M8. With no row of ours, an existing DATABASE_URL was set by hand —
   * an external Postgres, a Supabase URL. Overwriting it points a working site
   * at an empty local database on its next deploy, and the owner reads
   * "Создано" as the cause of an outage they would never connect to this
   * button. Refuse BEFORE provisioning: a decision, not a recovery.
   */
  it('refuses when DATABASE_URL is already set by hand, without touching the host', async () => {
    const { db, projectId } = makeDb();
    upsertProjectEnvVar(db, projectId, DATABASE_URL_KEY, 'postgres://u:p@elsewhere/db', {
      isSecret: true,
    });

    await expect(createDatabase(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'ENV_KEY_TAKEN',
      status: 409,
    });
    expect(calls).toEqual([]);
    expect(db.select().from(databases).all()).toEqual([]);
    expect(getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)).toBe(
      'postgres://u:p@elsewhere/db',
    );
  });

  /**
   * Review M9. `ready` with no variable is the worst of the three outcomes:
   * the owner is told it worked, the site cannot reach the database, and the
   * next attempt hits the 409 instead of fixing anything. Undo the host side
   * too.
   */
  it('rolls the HOST back too when the env injection fails', async () => {
    const { db, projectId } = makeDb();
    const spy = vi.spyOn(projectService, 'upsertProjectEnvVar').mockImplementationOnce(() => {
      throw new Error('disk full');
    });

    try {
      await expect(createDatabase(db, projectId, resolveKey)).rejects.toMatchObject({
        code: 'ENV_INJECTION_FAILED',
      });
    } finally {
      spy.mockRestore();
    }

    expect(verbs()).toEqual(['--ensure', '--create', '--drop']);
    expect(db.select().from(databases).all()).toEqual([]);
  });

  it('refuses a project name the helper would refuse, before opening SSH', async () => {
    const { db, projectId } = makeDb('Shop');
    await expect(createDatabase(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'INVALID_SLUG',
      status: 400,
    });
    expect(calls).toEqual([]);
  });
});

describe('dropDatabase', () => {
  it('drops on the host, deletes the row and removes DATABASE_URL', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    calls = [];

    expect(await dropDatabase(db, projectId, resolveKey)).toEqual({
      dropped: true,
      envKept: false,
      envKeptReason: null,
      // QA F-21: `null` = агенту бэкапов сказали (или говорить было нечего).
      backupWarning: null,
    });

    expect(verbs()).toEqual(['--drop']);
    expect(getDatabase(db, projectId)).toBeNull();
    expect(getProjectEnvVars(db, projectId).map((v) => v.key)).not.toContain(DATABASE_URL_KEY);
  });

  it('keeps the row (as `dropping`) when the helper fails, so the panel can retry', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    failVerb = '--drop';

    await expect(dropDatabase(db, projectId, resolveKey)).rejects.toBeInstanceOf(
      DatabaseServiceError,
    );

    // Forgetting a database that is still on the host is worse than showing a
    // row that says "dropping": one is invisible, the other is actionable.
    expect(getDatabase(db, projectId)!.status).toBe('dropping');
  });

  it('is a no-op for a project that never had one', async () => {
    const { db, projectId } = makeDb();
    expect(await dropDatabase(db, projectId, resolveKey)).toEqual({
      dropped: false,
      envKept: false,
      envKeptReason: null,
      backupWarning: null,
    });
    expect(calls).toEqual([]);
  });

  /**
   * Review M8. Between creation and deletion the owner may repoint
   * DATABASE_URL at an external database (Supabase, Neon, a managed cluster).
   * Deleting OUR database must not take that string with it — the site would
   * go down on its next deploy, caused by a button whose label says nothing
   * about env vars.
   */
  it('leaves DATABASE_URL alone when its value is no longer ours', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const foreign = 'postgres://u:p@db.example.com:5432/prod';
    upsertProjectEnvVar(db, projectId, DATABASE_URL_KEY, foreign, { isSecret: true });

    const result = await dropDatabase(db, projectId, resolveKey);

    expect(result).toEqual({
      dropped: true,
      envKept: true,
      envKeptReason: 'foreign',
      backupWarning: null,
    });
    expect(getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)).toBe(foreign);
  });

  it('still removes it when the value IS ours, untouched since creation', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const result = await dropDatabase(db, projectId, resolveKey);
    expect(result.envKept).toBe(false);
    expect(getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)).toBeNull();
  });

  /**
   * Re-review of М8. Everything after the helper call runs AFTER an
   * irreversible drop and after the row is gone, so a throw there does not
   * "fail the operation" — it HIDES an operation that already happened: the
   * panel answers 500, no audit entry is written, and the owner is left
   * believing the database is still there.
   *
   * The realistic trigger is a value nobody can decrypt — a half-finished
   * ENCRYPTION_KEY rotation, or a key that is gone for good. The conservative
   * answer is to keep the variable: deleting one whose contents nobody can
   * read is a guess, and the wrong guess takes a site down with no way back.
   */
  it('succeeds and KEEPS an undecryptable DATABASE_URL instead of throwing after the drop', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    // Ciphertext in the right envelope shape, sealed with a key this panel
    // does not have — exactly what a row left behind by a rotation looks like.
    const foreignKey = 'f'.repeat(64);
    db.update(envVariables)
      .set({ encryptedValue: encrypt('postgres://who:knows@x/y', foreignKey) })
      .where(and(eq(envVariables.projectId, projectId), eq(envVariables.key, DATABASE_URL_KEY)))
      .run();

    const result = await dropDatabase(db, projectId, resolveKey);

    // The drop itself really happened and is reported as success…
    expect(result).toEqual({
      dropped: true,
      envKept: true,
      envKeptReason: 'unreadable',
      backupWarning: null,
    });
    expect(verbs()).toContain('--drop');
    expect(getDatabase(db, projectId)).toBeNull();
    // …and the unreadable variable is still there for the owner to deal with.
    expect(
      db
        .select()
        .from(envVariables)
        .where(and(eq(envVariables.projectId, projectId), eq(envVariables.key, DATABASE_URL_KEY)))
        .all(),
    ).toHaveLength(1);
  });

  /**
   * The other half of the same fix: a value sealed under the PREVIOUS key is
   * still ours, and the fallback key is what lets the panel recognise it
   * rather than leaving a stale variable behind on every rotation.
   */
  it('recognises a value sealed under ENCRYPTION_KEY_OLD as ours and removes it', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const ourUrl = getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)!;

    const oldKey = process.env.ENCRYPTION_KEY as string;
    const newKey = 'b'.repeat(64);
    db.update(envVariables)
      .set({ encryptedValue: encrypt(ourUrl, oldKey) })
      .where(and(eq(envVariables.projectId, projectId), eq(envVariables.key, DATABASE_URL_KEY)))
      .run();
    process.env.ENCRYPTION_KEY = newKey;
    process.env.ENCRYPTION_KEY_OLD = oldKey;

    try {
      const result = await dropDatabase(db, projectId, resolveKey);
      expect(result).toEqual({
        dropped: true,
        envKept: false,
        envKeptReason: null,
        backupWarning: null,
      });
      expect(
        db
          .select()
          .from(envVariables)
          .where(and(eq(envVariables.projectId, projectId), eq(envVariables.key, DATABASE_URL_KEY)))
          .all(),
      ).toEqual([]);
    } finally {
      process.env.ENCRYPTION_KEY = oldKey;
      delete process.env.ENCRYPTION_KEY_OLD;
    }
  });
});

describe('the stored slug, not the project name (review I6)', () => {
  /**
   * `fd-db` takes a SLUG and derives `fdb_<slug>` itself. While the panel
   * passed `project.name` at call time, renaming a project pointed every later
   * --drop/--dump/--status at a database that does not exist — or, once
   * somebody took the old name, at THEIR database. The row remembers what was
   * created; the row is what gets acted on.
   */
  it('keeps acting on the original database after the project is renamed', async () => {
    const { db, projectId } = makeDb('shop');
    await createDatabase(db, projectId, resolveKey);
    expect(getDatabase(db, projectId)!.slug).toBe('shop');

    db.update(projects).set({ name: 'shop-v2' }).where(eq(projects.id, projectId)).run();
    calls = [];

    await checkDatabaseHealth(db, projectId, resolveKey);
    await dumpDatabase(db, projectId, resolveKey);
    await dropDatabase(db, projectId, resolveKey);

    const slugsSent = [
      ...helperCalls().map((c) => c.args[2]),
      ...calls.filter((c) => c.shell).map((c) => (c.shell as string).match(/--dump (\S+)/)?.[1]),
    ].filter(Boolean);
    expect(slugsSent).toEqual(['shop', 'shop', 'shop']);
    expect(slugsSent).not.toContain('shop-v2');
  });

  it('reports the same frozen slug to the backup agent', async () => {
    const { db, projectId } = makeDb('shop');
    await createDatabase(db, projectId, resolveKey);
    db.update(projects).set({ name: 'shop-v2' }).where(eq(projects.id, projectId)).run();
    // A renamed project would otherwise have the nightly agent dumping
    // `fdb_shop_v2` (does not exist) while the real database quietly stopped
    // being backed up.
    expect(serverPgDatabaseSlugs(db, 'srv1')).toEqual(['shop']);
  });

  it('omits databases that are not ready from PG_DATABASES', async () => {
    const { db, projectId } = makeDb('shop');
    await createDatabase(db, projectId, resolveKey);
    db.update(databases)
      .set({ status: 'dropping' })
      .where(eq(databases.projectId, projectId))
      .run();
    expect(serverPgDatabaseSlugs(db, 'srv1')).toEqual([]);
  });
});

/**
 * §3.17. Глагол `--set-password` был в хелпере с самого начала задачи П6, а
 * вызвать его было неоткуда. Опасность тут не в самом вызове, а в том, что
 * происходит ПОСЛЕ него: с этого момента хост держит пароль, которого больше
 * ни у кого нет, и любой сбой ниже оставляет базу, которую панель не может
 * открыть и не может назвать владельцу.
 */
describe('rotateDatabasePassword (§3.17)', () => {
  /** Пароль, которым панель СЧИТАЕТ базу открывающейся, — из самой строки. */
  const storedPassword = (db: DbClient, projectId: string): string => {
    const row = db.select().from(databases).where(eq(databases.projectId, projectId)).get()!;
    return decrypt(row.passwordEnc, process.env.ENCRYPTION_KEY!);
  };

  it('шлёт новый пароль на stdin, обновляет строку и DATABASE_URL', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const before = storedPassword(db, projectId);
    calls = [];

    const result = await rotateDatabasePassword(db, projectId, resolveKey);

    expect(verbs()).toEqual(['--set-password']);
    const call = helperCalls()[0]!;
    // Слаг — ХРАНИМЫЙ (ревью I6), пароль — на stdin и никогда в argv.
    expect(call.args).toEqual(['/usr/local/lib/frostdeploy/fd-db', '--set-password', 'shop']);
    const sent = (call.stdin ?? '').trim();
    expect(sent).toMatch(/^[0-9a-f]{48}$/);
    expect(sent).not.toBe(before);
    for (const c of helperCalls()) expect(c.args.join(' ')).not.toContain(sent);

    // Панель и хост снова согласны: и строка, и переменная несут НОВЫЙ пароль.
    expect(storedPassword(db, projectId)).toBe(sent);
    expect(getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)).toBe(
      buildDatabaseUrl('fdb_shop', sent, 'fdb_shop'),
    );
    expect(result).toEqual({ envKept: false, envKeptReason: null });
  });

  it('пишет DATABASE_URL тем же путём, что создание — env-stale сдвигается сам', async () => {
    // Ровно поэтому здесь `upsertProjectEnvVar`, а не UPDATE по таблице:
    // маркер «окружение изменилось с последнего деплоя» двигает именно он, и
    // панель честно говорит «применится со следующим деплоем».
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const spy = vi.spyOn(projectService, 'upsertProjectEnvVar');
    try {
      await rotateDatabasePassword(db, projectId, resolveKey);
      expect(spy).toHaveBeenCalledWith(
        db,
        projectId,
        DATABASE_URL_KEY,
        expect.stringContaining('postgres://fdb_shop:'),
        { isSecret: true },
      );
    } finally {
      spy.mockRestore();
    }
  });

  /**
   * Агент бэкапов с §6.23 входит в Postgres СВОЕЙ ролью по локальному сокету
   * (peer-аутентификация, пароля нет вовсе), а `PG_DATABASES` — список слагов,
   * который ротация не меняет. Лишний вызов сюда — это SSH-раундтрип, который
   * умеет только упасть.
   */
  it('не трогает конфиг бэкап-агента: список слагов не изменился', async () => {
    const { db, projectId } = makeDb();
    setEncryptedSetting(db, repoPasswordSettingKey('srv1'), 'repo-pw');
    await createDatabase(db, projectId, resolveKey);
    calls = [];

    await rotateDatabasePassword(db, projectId, resolveKey);

    expect(calls.filter((c) => c.args[1] === 'sites')).toEqual([]);
    expect(serverPgDatabaseSlugs(db, 'srv1')).toEqual(['shop']);
  });

  /**
   * Ревью M8, теперь на пути ротации: владелец мог перенацелить DATABASE_URL
   * на внешнюю базу. Перезаписать её значит увести работающий сайт на нашу.
   */
  it('оставляет ЧУЖОЙ DATABASE_URL в покое и говорит об этом', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    upsertProjectEnvVar(db, projectId, DATABASE_URL_KEY, 'postgres://neon/somewhere', {
      isSecret: true,
    });

    const result = await rotateDatabasePassword(db, projectId, resolveKey);

    expect(result).toEqual({ envKept: true, envKeptReason: 'foreign' });
    expect(getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)).toBe(
      'postgres://neon/somewhere',
    );
    // Но пароль на сервере всё равно сменён, и панель это записала.
    expect(verbs()).toContain('--set-password');
  });

  it('отказ хелпера не трогает ни строку, ни переменную', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const before = storedPassword(db, projectId);
    const url = getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY);
    failVerb = '--set-password';

    await expect(rotateDatabasePassword(db, projectId, resolveKey)).rejects.toThrow();

    expect(storedPassword(db, projectId)).toBe(before);
    expect(getDecryptedEnvVar(db, projectId, null, DATABASE_URL_KEY)).toBe(url);
  });

  /**
   * Самый неприятный сценарий: хелпер отработал, а бухгалтерия — нет. Тогда
   * хост держит пароль, которого нет ни у панели, ни в окружении проекта.
   * Возвращаем СТАРЫЙ пароль на место — половинчатая ротация хуже, чем
   * никакой, потому что владельцу сказали, что всё получилось.
   */
  it('возвращает старый пароль на хост, если записать новый не удалось', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const before = storedPassword(db, projectId);
    calls = [];
    const spy = vi.spyOn(projectService, 'upsertProjectEnvVar').mockImplementation(() => {
      throw new Error('диск кончился');
    });

    try {
      await expect(rotateDatabasePassword(db, projectId, resolveKey)).rejects.toMatchObject({
        code: 'PASSWORD_ROTATION_FAILED',
      });
    } finally {
      spy.mockRestore();
    }

    // Два вызова: новый пароль и откат к старому.
    expect(verbs()).toEqual(['--set-password', '--set-password']);
    expect((helperCalls()[1]!.stdin ?? '').trim()).toBe(before);
    // И строка снова несёт то, чем база реально открывается.
    expect(storedPassword(db, projectId)).toBe(before);
  });

  it('404, когда базы у проекта нет', async () => {
    const { db, projectId } = makeDb();
    await expect(rotateDatabasePassword(db, projectId, resolveKey)).rejects.toMatchObject({
      status: 404,
    });
  });
});

/**
 * §3.20. Дамп больше не проходит через кучу панели. Это не оптимизация: панель
 * держит root-доступ по SSH ко ВСЕМ управляемым серверам, поэтому её память —
 * не ресурс одного проекта, и «скачать дамп большой базы» не должно быть
 * способом её уронить.
 *
 * Три вещи делают стриминг честным, и все три проверяются ниже: байты не
 * декодируются (архив бинарный), отказ решается ДО заголовков (иначе владелец
 * получил бы 200 и обрезанный файл), а отказ ПОСЛЕ первых байт рвёт поток
 * (обрыв chunked-ответа — единственный оставшийся способ сказать «файл не
 * дочитан»).
 */
describe('openDatabaseDump (§3.20)', () => {
  const collect = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  };

  it('зовёт хелпер argv-стилем, без base64 и без шелл-конвейера', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    calls = [];

    const { filename, stream } = await openDatabaseDump(db, projectId, resolveKey);
    await collect(stream);

    // Никакого execShell: конвейер `| base64 | tr` существовал ровно затем,
    // чтобы обойти декодирование stdout, которого здесь больше нет.
    expect(calls.some((c) => c.cmd === 'sh')).toBe(false);
    expect(calls[0]!.args).toEqual(['/usr/local/lib/frostdeploy/fd-db', '--dump', 'shop']);
    expect(filename).toMatch(/^fdb_shop-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump$/);
  });

  it('отдаёт байты как есть, включая невалидный UTF-8 и несколько чанков', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    const raw = Buffer.from([0x50, 0x47, 0x44, 0x4d, 0x50, 0xff, 0xfe, 0x00, 0x01]);
    dumpChunks = [raw.subarray(0, 4), raw.subarray(4)];

    const { stream } = await openDatabaseDump(db, projectId, resolveKey);

    expect((await collect(stream)).equals(raw)).toBe(true);
  });

  it('отказ хелпера решается ДО первых байт и остаётся обычным 502', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    // Так падает отказ на аргументах: код возврата есть, stdout пуст.
    dumpChunks = [];
    failVerb = '--dump';

    await expect(openDatabaseDump(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'HELPER_FAILED',
      status: 502,
    });
  });

  it('пустой дамп при нулевом коде — тоже отказ, а не файл на 0 байт', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    dumpChunks = [];

    await expect(openDatabaseDump(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'EMPTY_DUMP',
    });
  });

  /**
   * Ровно то, ради чего в буферной версии стоял `set -o pipefail` (ревью I2):
   * pg_dump, умерший на середине, не должен доехать до владельца как готовый
   * архив. Заголовки уже ушли, поэтому единственный оставшийся способ сказать
   * «не дочитано» — оборвать поток.
   */
  it('рвёт поток, если pg_dump упал ПОСЛЕ первых байт', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    dumpChunks = [Buffer.from('PGDMP-half')];
    failVerb = '--dump';

    const { stream } = await openDatabaseDump(db, projectId, resolveKey);

    await expect(collect(stream)).rejects.toThrow(/кодом 2/);
  });
});

describe('checkDatabaseHealth / dumpDatabase', () => {
  it('parses the helper’s JSON status', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    expect(await checkDatabaseHealth(db, projectId, resolveKey)).toEqual({
      ready: true,
      exists: true,
      listenAddresses: null,
    });
  });

  it('фолбэк `dumpDatabase` всё ещё гонит base64 через память (для guest-guard)', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    // Bytes that are NOT valid UTF-8: a plain text round-trip would replace
    // them with U+FFFD and hand the owner an archive pg_restore cannot read.
    const raw = Buffer.from([0x50, 0x47, 0x44, 0x4d, 0x50, 0xff, 0xfe, 0x00, 0x01]);
    dumpBase64 = `${raw.toString('base64')}\n`;

    const { filename, data } = await dumpDatabase(db, projectId, resolveKey);

    const shell = calls.find((c) => c.cmd === 'sh')!.shell!;
    expect(shell).toContain('sudo /usr/local/lib/frostdeploy/fd-db --dump shop');
    // `base64 -w0` is GNU-only and this also runs on the panel's own host.
    expect(shell).toContain("| base64 | tr -d '\\n'");
    // Review I2: without pipefail the pipeline's exit code is `tr`'s — always
    // 0 — so a pg_dump that died mid-stream produced a TRUNCATED archive that
    // the panel handed over as a success.
    expect(shell.startsWith('set -o pipefail;')).toBe(true);
    expect(data.equals(raw)).toBe(true);
    expect(filename).toMatch(/^fdb_shop-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.dump$/);
  });

  it('reports a mid-stream pg_dump failure instead of a truncated archive (I2)', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    // Exactly what pipefail exists to catch: bytes on stdout AND a non-zero
    // status from the first stage of the pipe.
    dumpBase64 = Buffer.from('PGDMP-half').toString('base64');
    failVerb = '--dump';

    await expect(dumpDatabase(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'HELPER_FAILED',
    });
  });

  it('refuses an empty dump rather than handing over a 0-byte file', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    dumpBase64 = '';
    await expect(dumpDatabase(db, projectId, resolveKey)).rejects.toMatchObject({
      code: 'EMPTY_DUMP',
    });
  });

  it('404s the dump for a project with no database', async () => {
    const { db, projectId } = makeDb();
    await expect(dumpDatabase(db, projectId, resolveKey)).rejects.toMatchObject({ status: 404 });
  });
});

/**
 * QA F-21 (живой прогон 2026-08-29): управляемая база молча не попадала в
 * бэкап. `PG_DATABASES` наполнялся ТОЛЬКО при провижининге сервера, поэтому
 * база, созданная после настройки бэкапов, в ночной снимок не входила
 * никогда — при том, что панель показывала бэкапы зелёными, прогон
 * отчитывался успехом, а в снимок попадал `shared/.env` со строкой
 * подключения. То есть пароль к базе в бэкапе был, а самой базы — нет.
 *
 * Лечение — здесь: и создание, и удаление сами доносят список до агента.
 * Проверяем ровно два свойства, ради которых это писалось: список
 * ДОЕЗЖАЕТ, и провал доставки НЕ отменяет операцию (база создана — значит
 * создана; база удалена — значит удалена), а превращается в предупреждение.
 */
describe('createDatabase / dropDatabase → PG_DATABASES бэкап-агента (QA F-21)', () => {
  const CONFIG_HELPER = '/usr/local/lib/frostdeploy/fd-backup-config';

  const configCalls = (): RecordedCall[] =>
    calls.filter((c) => c.cmd === 'sudo' && c.args[0] === CONFIG_HELPER);

  function enableBackups(db: DbClient): void {
    setEncryptedSetting(db, repoPasswordSettingKey('srv1'), 'repo-pw');
  }

  it('дописывает слаг в конфиг агента сразу после создания', async () => {
    const { db, projectId } = makeDb();
    enableBackups(db);

    await createDatabase(db, projectId, resolveKey);

    expect(configCalls()).toHaveLength(1);
    expect(configCalls()[0]!.args).toEqual([CONFIG_HELPER, 'sites']);
    expect(configCalls()[0]!.stdin).toContain('PG_DATABASES=shop');
    // Никаких секретов в этом кадре: только [conf].
    expect(configCalls()[0]!.stdin).not.toContain('[password]');
    // И только ПОСЛЕ того, как база действительно создана.
    expect(verbs().slice(0, 2)).toEqual(['--ensure', '--create']);
  });

  it('не ходит к агенту, когда бэкапы на сервере не настроены', async () => {
    const { db, projectId } = makeDb();
    await createDatabase(db, projectId, resolveKey);
    expect(configCalls()).toEqual([]);
  });

  it('провал доставки не отменяет создание, но говорит об этом владельцу', async () => {
    const { db, projectId } = makeDb();
    enableBackups(db);
    failVerb = 'sites';

    const result = await createDatabase(db, projectId, resolveKey);

    // База на месте: строка ready, DATABASE_URL записан, отката нет.
    expect(result.database.status).toBe('ready');
    expect(getDatabase(db, projectId)).not.toBeNull();
    expect(getProjectEnvVars(db, projectId).some((v) => v.key === DATABASE_URL_KEY)).toBe(true);
    // Но владелец предупреждён — иначе это ровно тот молчаливый пробел,
    // который F-21 и описывает.
    expect(result.warning).toContain(ENV_APPLIES_NEXT_DEPLOY);
    expect(result.warning).toMatch(/бэкап/i);
  });

  it('после удаления базы шлёт агенту конфиг БЕЗ её слага', async () => {
    const { db, projectId } = makeDb();
    enableBackups(db);
    await createDatabase(db, projectId, resolveKey);
    calls = [];

    await dropDatabase(db, projectId, resolveKey);

    expect(configCalls()).toHaveLength(1);
    // Агент, которому оставили удалённую базу, каждую ночь пытается снять
    // дамп несуществующего — и пишет предупреждение вместо работы.
    expect(configCalls()[0]!.stdin).not.toContain('PG_DATABASES');
    // Порядок: сначала настоящий drop, потом бухгалтерия.
    expect(verbs()[0]).toBe('--drop');
  });

  it('провал доставки НЕ прячет уже случившееся удаление', async () => {
    const { db, projectId } = makeDb();
    enableBackups(db);
    await createDatabase(db, projectId, resolveKey);
    calls = [];
    failVerb = 'sites';

    const result = await dropDatabase(db, projectId, resolveKey);

    expect(result.dropped).toBe(true);
    expect(getDatabase(db, projectId)).toBeNull();
  });
});
