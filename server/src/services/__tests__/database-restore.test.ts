/**
 * §3.18 — восстановление управляемой базы из ночного снимка, панельная сторона.
 *
 * Ночной снимок содержал `pg/<slug>.dump` с самой задачи П6, а обратного пути
 * из панели не было: процедура жила в runbook 07 и требовала оператора с SSH.
 *
 * Проверяется здесь ровно то, что решает, будет ли эта кнопка безопасной:
 * ПОРЯДОК (всё, что умеет отказать, отказывает ДО `--clean`), форма вызова
 * хелпера (дамп на stdin, а не путь к файлу в argv привилегированного
 * pg_restore) и уборка staged-копии клиентских данных.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as schema from '@fd/db';
import { databases, projects, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { ExecOpts, ExecResult, Executor } from '../../lib/executor/types.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';
process.env.FD_DB_HELPER = '/usr/local/lib/frostdeploy/fd-db';

const { planPgRestore, runPgRestore, pgDumpIncludePath } = await import('../database-restore.js');
const { DatabaseServiceError } = await import('../database-service.js');

/** Одна запись `restic ls --json` про дамп управляемой базы. */
const AGENT_STAGING = '/var/lib/frostdeploy-backup/staging/sites.aB3xYz';

let scratchRoot: string;
let localCalls: Array<{ cmd: string; args: string[] }> = [];
let targetCalls: string[] = [];

/** Что stub `restic ls` покажет в снимке. */
let lsEntries: Array<{ path: string; type: string; size?: number }> = [];
/** Байты, которые «восстановит» restic в scratch (null — не создавать файл). */
let restoredDump: Buffer | null = null;
/** Ответ `fd-db --restore` на целевом сервере. */
let helperReply =
  '{"ok":true,"engine":"postgres","name":"fdb_shop","restored":true,"ignoredErrors":0}';
let helperExit = 0;

const local: Executor = {
  target: 'panel',
  async exec(cmd: string, args: string[]): Promise<ExecResult> {
    localCalls.push({ cmd, args });
    if (args[0] === 'snapshots') {
      // Слой сайтов — иначе сработал бы страж слоя (resolveSitesSnapshot).
      return {
        stdout: JSON.stringify([{ id: 'abc123', tags: ['instance:sites'] }]),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'ls') {
      return {
        stdout: lsEntries.map((e) => JSON.stringify(e)).join('\n'),
        stderr: '',
        exitCode: 0,
      };
    }
    if (args[0] === 'restore') {
      const targetIdx = args.indexOf('--target');
      const scratch = args[targetIdx + 1]!;
      if (restoredDump) {
        const dir = join(scratch, AGENT_STAGING.replace(/^\//, ''), 'pg');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'shop.dump'), restoredDump);
      }
      return { stdout: '', stderr: '', exitCode: 0 };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  },
  async execShell(): Promise<ExecResult> {
    return { stdout: '', stderr: '', exitCode: 0 };
  },
  async writeFile() {},
  async readFile() {
    return '';
  },
  async fileExists() {
    return false;
  },
};

const target: Executor = {
  target: 'srv1',
  async exec(): Promise<ExecResult> {
    return { stdout: '', stderr: '', exitCode: 0 };
  },
  async execShell(script: string, _opts: ExecOpts = {}): Promise<ExecResult> {
    targetCalls.push(script);
    if (script.includes('getent passwd')) {
      return { stdout: '/home/frostdeploy\n', stderr: '', exitCode: 0 };
    }
    if (script.includes('--restore')) {
      return { stdout: helperReply, stderr: 'fd-db: boom', exitCode: helperExit };
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  },
  async writeFile() {},
  async readFile() {
    return '';
  },
  async fileExists() {
    return false;
  },
};

const deps = (db: DbClient) => ({
  db,
  resolvePrivateKey: async (): Promise<string> => 'unused',
  localExecutor: local,
  targetExecutorFor: async (): Promise<Executor> => target,
  resticEnvOverride: { RESTIC_REPOSITORY: '/tmp/repo', RESTIC_PASSWORD: 'pw' },
});

function makeDb(withRow = true): { db: DbClient; projectId: string } {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 'srv1', name: 'panel', host: '127.0.0.1', isLocal: true }).run();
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
  if (withRow) {
    db.insert(databases)
      .values({
        id: 'db1',
        projectId: project.id,
        serverId: 'srv1',
        slug: 'shop',
        engine: 'postgres',
        dbName: 'fdb_shop',
        dbUser: 'fdb_shop',
        passwordEnc: 'ignored',
        status: 'ready',
      })
      .run();
  }
  return { db, projectId: project.id };
}

beforeEach(() => {
  scratchRoot = mkdtempSync(join(tmpdir(), 'fd-pgrestore-'));
  process.env.FD_BACKUP_RESTORE_ROOT = scratchRoot;
  localCalls = [];
  targetCalls = [];
  lsEntries = [{ path: `${AGENT_STAGING}/pg/shop.dump`, type: 'file', size: 4096 }];
  restoredDump = Buffer.from('PGDMP-fake-custom-format-archive');
  helperReply =
    '{"ok":true,"engine":"postgres","name":"fdb_shop","restored":true,"ignoredErrors":0}';
  helperExit = 0;
});

afterEach(() => {
  rmSync(scratchRoot, { recursive: true, force: true });
  delete process.env.FD_BACKUP_RESTORE_ROOT;
  vi.restoreAllMocks();
});

describe('pgDumpIncludePath', () => {
  /**
   * Каталог staging несёт случайный суффикс (`staging/<instance>.XXXXXX` в
   * scripts/fd-backup), поэтому в шаблоне ровно ОДНА `*`-компонента: include-
   * паттерны restic не перешагивают `/` на `*`, значит расшириться этому
   * пути некуда.
   */
  it('одна звёздочка ровно на случайный суффикс staging', () => {
    expect(pgDumpIncludePath('shop')).toBe('/var/lib/frostdeploy-backup/staging/*/pg/shop.dump');
    expect(pgDumpIncludePath('shop').split('*')).toHaveLength(2);
  });
});

describe('planPgRestore (dry-run)', () => {
  it('находит дамп в снимке и называет его размер', async () => {
    const { db, projectId } = makeDb();
    const plan = await planPgRestore(deps(db), projectId, 'latest');
    expect(plan).toEqual({
      snapshotId: 'abc123',
      slug: 'shop',
      dbName: 'fdb_shop',
      found: true,
      bytes: 4096,
    });
  });

  /**
   * Главное, ради чего dry-run вообще есть: снимок, снятый ДО создания базы,
   * дампа не содержит. Узнать это после `--clean` значило бы получить пустую
   * базу и нечем её наполнить.
   */
  it('честно говорит «дампа нет», а не молчит', async () => {
    const { db, projectId } = makeDb();
    lsEntries = [{ path: '/srv/frostdeploy/shop/shared/.env', type: 'file', size: 10 }];
    const plan = await planPgRestore(deps(db), projectId, 'abc123');
    expect(plan.found).toBe(false);
    expect(plan.bytes).toBe(0);
  });

  it('не путает дамп ЧУЖОЙ базы со своим', async () => {
    const { db, projectId } = makeDb();
    lsEntries = [{ path: `${AGENT_STAGING}/pg/other-shop.dump`, type: 'file', size: 999 }];
    expect((await planPgRestore(deps(db), projectId, 'abc123')).found).toBe(false);
  });

  it('404, когда у проекта нет базы', async () => {
    const { db, projectId } = makeDb(false);
    await expect(planPgRestore(deps(db), projectId, 'abc123')).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('runPgRestore', () => {
  const restoreCall = (): string | undefined => targetCalls.find((s) => s.includes('--restore'));

  it('кормит хелпер дампом со STDIN, а не путём в argv', async () => {
    const { db, projectId } = makeDb();

    const result = await runPgRestore(deps(db), projectId, 'latest');

    expect(result).toMatchObject({ ok: true, dbName: 'fdb_shop', ignoredErrors: 0 });
    const call = restoreCall();
    // Ровно один слаг и перенаправление, сделанное НЕПРИВИЛЕГИРОВАННЫМ шеллом
    // вызывающего: панель не получает права назвать файл привилегированному
    // pg_restore, а хелпер не обязан валидировать чужой путь.
    expect(call).toMatch(/sudo '\/usr\/local\/lib\/frostdeploy\/fd-db' --restore 'shop' </);
    expect(call).toContain('/pg.dump');
    // И никаких флагов pg_restore снаружи.
    expect(call).not.toMatch(/pg_restore/);
  });

  it('распаковывает из репозитория ТОЛЬКО дамп этой базы', async () => {
    const { db, projectId } = makeDb();
    await runPgRestore(deps(db), projectId, 'abc123');
    const restore = localCalls.find((c) => c.args[0] === 'restore')!;
    expect(restore.args).toContain('--include');
    expect(restore.args).toContain('/var/lib/frostdeploy-backup/staging/*/pg/shop.dump');
  });

  /**
   * Всё, что умеет отказать, обязано отказать ДО `--clean`: после него база
   * пуста, и «дампа-то в снимке и не было» — это уже не сообщение об ошибке, а
   * потеря данных.
   */
  it('отказывает, если дампа в снимке нет — база НЕ тронута', async () => {
    const { db, projectId } = makeDb();
    restoredDump = null;

    await expect(runPgRestore(deps(db), projectId, 'abc123')).rejects.toMatchObject({
      code: 'DUMP_NOT_IN_SNAPSHOT',
    });
    expect(restoreCall()).toBeUndefined();
  });

  it('отказывает на файле, который не похож на архив pg_dump -Fc', async () => {
    // Аналог validateSqliteFile на гранулярном пути: обрезанный или нулевой
    // файл сначала опустошил бы базу, а потом не смог бы её наполнить.
    const { db, projectId } = makeDb();
    restoredDump = Buffer.from('not-an-archive');

    await expect(runPgRestore(deps(db), projectId, 'abc123')).rejects.toMatchObject({
      code: 'DUMP_CORRUPT',
    });
    expect(restoreCall()).toBeUndefined();
  });

  it('провал хелпера доезжает его собственным текстом', async () => {
    const { db, projectId } = makeDb();
    helperExit = 1;
    helperReply = '{"ok":false,"error":"базы fdb_shop на этом сервере нет"}';

    await expect(runPgRestore(deps(db), projectId, 'abc123')).rejects.toMatchObject({
      code: 'HELPER_FAILED',
      message: expect.stringContaining('на этом сервере нет'),
    });
  });

  it('число пропущенных операторов доезжает наверх, а не теряется', async () => {
    const { db, projectId } = makeDb();
    helperReply = '{"ok":true,"name":"fdb_shop","restored":true,"ignoredErrors":7}';
    expect((await runPgRestore(deps(db), projectId, 'abc123')).ignoredErrors).toBe(7);
  });

  /** Staging держит НЕЗАШИФРОВАННУЮ копию клиентской базы. */
  it('сносит staging на любом исходе — и на успехе, и на провале', async () => {
    const { db, projectId } = makeDb();
    await runPgRestore(deps(db), projectId, 'abc123');
    expect(targetCalls.some((s) => s.startsWith('rm -rf '))).toBe(true);

    targetCalls = [];
    helperExit = 1;
    helperReply = '{"ok":false,"error":"boom"}';
    await runPgRestore(deps(db), projectId, 'abc123').catch(() => undefined);
    expect(targetCalls.some((s) => s.startsWith('rm -rf '))).toBe(true);
  });

  it('не оставляет собственный scratch на диске панели', async () => {
    const { db, projectId } = makeDb();
    await runPgRestore(deps(db), projectId, 'abc123');
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(scratchRoot).filter((e) => e.startsWith('pgrestore-'))).toEqual([]);
  });

  it('409, когда бэкапы на сервере не настроены', async () => {
    const { db, projectId } = makeDb();
    const { resticEnvOverride: _drop, ...withoutOverride } = deps(db);
    await expect(runPgRestore(withoutOverride, projectId, 'abc123')).rejects.toBeInstanceOf(
      DatabaseServiceError,
    );
    // Ни одного вызова restic: отказ до всякой работы.
    expect(localCalls).toEqual([]);
    expect(existsSync(join(scratchRoot, 'anything'))).toBe(false);
  });
});
